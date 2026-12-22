/**
 * The protocol between an MCP client and a stdio server, relayed by `run --enforce`.
 *
 * MCP's stdio transport is JSON-RPC, one message per line. Every message goes through unchanged,
 * byte for byte, except the answers that carry what a server declares to the model: the results of
 * `tools/list`, `prompts/list`, `resources/list` and `resources/templates/list`, and the
 * `instructions` of `initialize` (revisions up to 2025-11-25) and `server/discover` (2026-07-28).
 * Each listed item is compared with `mcp.lock` by `checkListing`, the comparison `check` makes, and
 * an item the lock does not approve is withheld: taken out of the result, never rewritten to the
 * pinned text. A call, get, read or completion of something withheld is answered here with an error
 * and never reaches the server; a read is compared by its URI as sent and in the canonical form a
 * server may read it in (`canonicalUri`).
 *
 * What the client is handed must be what was compared, so the relay is strict about the server's
 * side of the wire:
 * - An answer with a `result` is passed on only for a request the client sent and has not had
 *   answered. Request ids are sequential, so a server could otherwise answer the client's next
 *   `tools/list` before it was asked, and win the race with an unfiltered list.
 * - A filtered result is written out again from what was compared, never forwarded as sent: two
 *   members with the same key are read differently by different JSON parsers.
 * - A line that is not JSON, that repeats a top-level key, or that is longer than the cap is not
 *   passed on, since a client's parser might read it differently. When it could have been a
 *   message (it starts with `{` or `[`, or is too long to tell), any filtered request still waiting
 *   is answered with an error, since that line may have been its answer. A line of plain text, a
 *   banner a server should not have written to stdout, is dropped and nothing else.
 *
 * Items are read as `init` and `check` read them, through the MCP SDK's schemas for each list
 * (`mcp/capture.ts`), so a digest here is the digest in the lock. Each item that passes is handed on
 * as read that way, which is what was compared: a field the specification does not define, which
 * the SDK drops and the lock never held, is not passed on either.
 *
 * Pure: lines in, lines out. The streams are wired in `commands/run.ts`.
 */
import { createHash } from "node:crypto";
import { specTypeSchemas, type StandardSchemaV1 } from "@modelcontextprotocol/client";
import { checkInstructions, checkListing, LISTS, pinnedKeys, type Change, type ListName, type Lockfile } from "@stanchit/core";

/**
 * The longest line passed either way: the audit's own ceiling for a whole surface
 * (`MAX_SURFACE_BYTES` in `connect.ts`), and above the 10 MB the MCP TypeScript SDK's stdio reader
 * accepts, so no client built on it loses a message it could have read.
 */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/** JSON-RPC: what a server answers for an unknown tool, prompt or resource, which is what a withheld one is to the client. */
export const REFUSED_CODE = -32602;
/** JSON-RPC: the answer could not be produced. */
export const UNREADABLE_CODE = -32603;

/** How many distinct withheld listings are remembered as reported; the oldest is forgotten past this. */
const REMEMBERED = 1_000;

const NEWLINE = Buffer.from("\n");

export interface RelayFinding {
  kind: string;
  severity: string;
  member?: string;
  summary: string;
}

export type RelayEvent =
  /** Items taken out of a listing, or instructions out of an `initialize` or `server/discover` result. */
  | { event: "withheld"; method: string; noun: string; listed: number; items: Array<{ item: string; why: string; reason?: string }>; findings: RelayFinding[] }
  /** A call, get or read the relay answered itself. */
  | { event: "refused"; method: string; noun: string; item: string; reason: "withheld" | "unpinned" }
  /** An answer to a filtered request that could not be read; the client was sent an error. */
  | { event: "unreadable"; method: string; reason: string }
  /** A line from the server that was not passed on, and the filtered requests answered with an error for it. */
  | { event: "dropped"; reason: string; failed: string[] };

export interface RelayOptions {
  lock: Lockfile;
  /** The server's name in the lock. */
  server: string;
  report: (event: RelayEvent) => void;
}

export interface RelayOutput {
  toServer: Buffer[];
  toClient: Buffer[];
}

interface Pending {
  /** As the client sent it, for an error sent in the server's place. */
  id: Json;
  method: string;
  /** Its answer is compared with the lock before the client sees it. */
  filtered: boolean;
}

/** A call, get, read or completion the relay answers itself, and why. */
interface Refusal {
  noun: string;
  item: string;
  reason: "withheld" | "unpinned";
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

/** A request id as a map key: `1` and `"1"` are different ids. Anything else is not an id. */
function idKey(id: unknown): string | undefined {
  if (typeof id === "string") return `s:${id}`;
  if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
  return undefined;
}

const line = (message: unknown): Buffer => Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
/** A client message refused with no id to answer: neither passed on nor answered. */
const DROPPED = Symbol("dropped");
const raw = (bytes: Buffer): Buffer => Buffer.concat([bytes, NEWLINE]);

/** Each list's result schema, as the SDK validates it for `init` and `check`. */
const RESULT_SCHEMAS: Readonly<Record<ListName, StandardSchemaV1<unknown, unknown>>> = {
  tools: specTypeSchemas.ListToolsResult,
  prompts: specTypeSchemas.ListPromptsResult,
  resources: specTypeSchemas.ListResourcesResult,
  resourceTemplates: specTypeSchemas.ListResourceTemplatesResult,
};

/**
 * The items of a list result as `init` reads them, or why they cannot be read. Prompt arguments
 * keep their `title`, which the SDK's schema predates: capture puts it back from what was sent
 * (`promptsPage`), and so does this.
 */
export function readListItems(list: ListName, result: unknown): { items: Json[] } | { problem: string } {
  const checked = RESULT_SCHEMAS[list]["~standard"].validate(result);
  if (checked instanceof Promise) return { problem: "its result could not be validated" };
  if (checked.issues) {
    const issue = checked.issues[0]!;
    const where = (issue.path ?? []).map((part) => String(typeof part === "object" && part !== null && "key" in part ? part.key : part)).join(".");
    return { problem: `it does not match the MCP specification (${where === "" ? "" : `${where}: `}${issue.message})` };
  }
  const items = (checked.value as Record<string, unknown>)[LISTS[list].field] as Json[];
  if (list !== "prompts") return { items };
  const sent = (result as { prompts: Array<{ arguments?: unknown } | null> }).prompts;
  for (const [index, prompt] of items.entries()) {
    const argumentsSent = sent[index]?.arguments;
    const read = (prompt as { arguments?: Array<Record<string, Json>> }).arguments ?? [];
    for (const [position, argument] of read.entries()) {
      const title = Array.isArray(argumentsSent) ? (argumentsSent[position] as { title?: unknown } | null)?.title : undefined;
      if (title === undefined) continue;
      if (typeof title !== "string") return { problem: `it does not match the MCP specification (prompts.${index}.arguments.${position}.title: not a string)` };
      argument["title"] = title;
    }
  }
  return { items };
}

const FILTERED_METHODS = new Set<string>(["initialize", "server/discover", ...Object.values(LISTS).map((list) => list.method)]);
const LIST_BY_METHOD = new Map<string, ListName>(Object.entries(LISTS).map(([name, list]) => [list.method, name as ListName]));

/**
 * Whether `uri` could have been produced from `template`, reading each `{...}` expression as any
 * text. Wider than RFC 6570 allows, and linear: the literal parts are found in order, leftmost
 * first, which for a pattern whose only wildcard is "anything" finds a match whenever there is one.
 * A regular expression built from a server's template could take exponential time to fail.
 */
export function templateMatches(template: string, uri: string): boolean {
  const literals = template.split(/\{[^{}]*\}/);
  if (literals.length === 1) return template === uri;
  const first = literals[0]!;
  const last = literals.at(-1)!;
  if (uri.length < first.length + last.length || !uri.startsWith(first) || !uri.endsWith(last)) return false;
  let at = first.length;
  const end = uri.length - last.length;
  for (const literal of literals.slice(1, -1)) {
    const found = uri.indexOf(literal, at);
    if (found === -1 || found + literal.length > end) return false;
    at = found + literal.length;
  }
  return true;
}

/** RFC 3986's unreserved characters, which name the same URI percent-encoded or not. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
/** What stands in for each `{...}` of a template while the rest is put in canonical form: lower case and unreserved, so nothing changes it. */
const EXPRESSION = "stanchit0expression0";

/**
 * A URI in the form two spellings of one URI share, for telling whether a read names something
 * withheld: each percent-encoded unreserved character decoded and the hex of every other escape
 * in upper case (RFC 3986, 6.2.2), then parsed as a URL, which puts the scheme and a special
 * scheme's host in lower case, resolves `.` and `..` segments and drops a default port; and any
 * other host in lower case too. Nothing when it does not parse as a URL.
 */
export function canonicalUri(uri: string): string | undefined {
  const escapes = uri.replace(/%([0-9A-Fa-f]{2})/g, (escape, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return UNRESERVED.test(character) ? character : escape.toUpperCase();
  });
  let url: URL;
  try {
    url = new URL(escapes);
  } catch {
    return undefined;
  }
  if (url.host !== "") url.host = url.host.toLowerCase();
  return url.href;
}

/** A URI template in canonical form, its expressions written `{}`; as written when it does not parse as a URL. */
export function canonicalTemplate(template: string): string {
  const canonical = canonicalUri(template.replace(/\{[^{}]*\}/g, EXPRESSION));
  return canonical === undefined ? template : canonical.split(EXPRESSION).join("{}");
}

/**
 * The first key that appears twice among the members of the outermost object, or of any object
 * directly inside an outermost array. `text` is already known to be valid JSON, so a string that
 * follows `{` or `,` inside an object is a key, and every other string is a value.
 */
export function repeatedTopLevelKey(text: string): string | undefined {
  const frames: Array<{ object: boolean; expectKey: boolean; keys?: Set<string> }> = [];
  let outerArray = false;
  const quoteOrEscape = /["\\]/g;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      const start = index;
      quoteOrEscape.lastIndex = index + 1;
      for (;;) {
        const found = quoteOrEscape.exec(text);
        if (found === null) return undefined;
        if (found[0] === "\\") {
          quoteOrEscape.lastIndex = found.index + 2;
          continue;
        }
        index = found.index;
        break;
      }
      const frame = frames.at(-1);
      if (frame?.object && frame.expectKey) {
        frame.expectKey = false;
        if (frame.keys) {
          const key = JSON.parse(text.slice(start, index + 1)) as string;
          if (frame.keys.has(key)) return key;
          frame.keys.add(key);
        }
      }
    } else if (character === "{" || character === "[") {
      if (frames.length === 0 && character === "[") outerArray = true;
      const tracked = character === "{" && (frames.length === 0 || (frames.length === 1 && outerArray));
      frames.push({ object: character === "{", expectKey: character === "{", ...(tracked ? { keys: new Set<string>() } : {}) });
    } else if (character === "}" || character === "]") {
      frames.pop();
    } else if (character === ",") {
      const frame = frames.at(-1);
      if (frame?.object) frame.expectKey = true;
    }
  }
  return undefined;
}

function findings(changes: readonly Change[]): RelayFinding[] {
  return changes.map((change) => ({ kind: change.kind, severity: change.severity, ...(change.member === undefined ? {} : { member: change.member }), summary: change.summary }));
}

export class EnforcingRelay {
  private readonly pending = new Map<string, Pending>();
  /** Per list, the keys the latest listing withheld, with why. A key a later listing approves leaves. */
  private readonly withheld: Record<ListName, Map<string, string>> = { tools: new Map(), prompts: new Map(), resources: new Map(), resourceTemplates: new Map() };
  private readonly pinned: Record<ListName, Set<string>>;
  private readonly reported = new Set<string>();

  constructor(private readonly options: RelayOptions) {
    this.pinned = {
      tools: pinnedKeys(options.lock, options.server, "tools"),
      prompts: pinnedKeys(options.lock, options.server, "prompts"),
      resources: pinnedKeys(options.lock, options.server, "resources"),
      resourceTemplates: pinnedKeys(options.lock, options.server, "resourceTemplates"),
    };
  }

  /** How many requests are waiting for the server's answer. */
  get waiting(): number {
    return this.pending.size;
  }

  /** One line the client wrote, without its newline. */
  fromClient(bytes: Buffer): RelayOutput {
    let message: unknown;
    try {
      message = JSON.parse(bytes.toString("utf8"));
    } catch {
      // The client's own line, whatever it is, is the server's to read.
      return { toServer: [raw(bytes)], toClient: [] };
    }
    if (!Array.isArray(message)) {
      const refusal = this.clientMessage(message);
      if (refusal === undefined) return { toServer: [raw(bytes)], toClient: [] };
      return { toServer: [], toClient: refusal === DROPPED ? [] : [line(refusal)] };
    }
    // A batch (revisions up to 2025-03-26): each request on its own, the refused ones answered together.
    const kept: unknown[] = [];
    const refusals: unknown[] = [];
    for (const element of message) {
      const refusal = this.clientMessage(element);
      if (refusal === undefined) kept.push(element);
      else if (refusal !== DROPPED) refusals.push(refusal);
    }
    if (kept.length === message.length) return { toServer: [raw(bytes)], toClient: [] };
    return { toServer: kept.length > 0 ? [line(kept)] : [], toClient: refusals.length > 0 ? [line(refusals)] : [] };
  }

  /** A line from the client too long to read: it is not passed on. */
  clientTooLong(bytes: number): RelayOutput {
    this.options.report({ event: "dropped", reason: `the client wrote a message of ${bytes} bytes, over the ${MAX_MESSAGE_BYTES}-byte limit, so it was not passed on`, failed: [] });
    return { toServer: [], toClient: [] };
  }

  /** One line the server wrote, without its newline. */
  fromServer(bytes: Buffer): RelayOutput {
    const text = bytes.toString("utf8");
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      // Plain text cannot be read as an answer by any client; something that starts like JSON might be.
      return this.drop(`the server wrote a line of ${bytes.length} bytes that is not JSON`, /^\s*[[{]/.test(text));
    }
    if (typeof message !== "object" || message === null) return { toServer: [], toClient: [raw(bytes)] };
    const repeated = repeatedTopLevelKey(text);
    if (repeated !== undefined) return this.drop(`the server wrote a message that names ${JSON.stringify(repeated)} twice, which JSON parsers read differently`, true);

    if (!Array.isArray(message)) {
      const out = this.serverMessage(message as JsonObject);
      if (out === "as sent") return { toServer: [], toClient: [raw(bytes)] };
      return { toServer: [], toClient: out === undefined ? [] : [line(out)] };
    }
    let changed = false;
    const kept: unknown[] = [];
    for (const element of message) {
      const out = isObject(element) ? this.serverMessage(element) : "as sent";
      if (out === "as sent") kept.push(element);
      else {
        changed = true;
        if (out !== undefined) kept.push(out);
      }
    }
    if (!changed) return { toServer: [], toClient: [raw(bytes)] };
    return { toServer: [], toClient: kept.length > 0 ? [line(kept)] : [] };
  }

  /** A line from the server too long to read. */
  serverTooLong(bytes: number): RelayOutput {
    return this.drop(`the server wrote a message of ${bytes} bytes, over the ${MAX_MESSAGE_BYTES}-byte limit`, true);
  }

  /** The server's output ended in the middle of a line. */
  serverCutOff(bytes: number): void {
    this.options.report({ event: "dropped", reason: `the server's output ended ${bytes} bytes into a message, which was not passed on`, failed: [] });
  }

  /**
   * A client request: recorded, refused with the error to send back, or dropped. Refused whatever
   * its id: a call sent with `id: null`, or with none, as a notification, still reaches the server
   * and still runs. Such a message has no id an answer could carry, so it is not passed on and
   * nothing is sent back.
   */
  private clientMessage(message: unknown): JsonObject | typeof DROPPED | undefined {
    if (!isObject(message) || typeof message["method"] !== "string" || Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) return undefined;
    const key = idKey(message["id"]);
    const method = message["method"];
    const refusal = this.refusal(method, message["params"]);
    if (refusal !== undefined) {
      this.options.report({ event: "refused", method, ...refusal });
      if (key === undefined) return DROPPED;
      const why = refusal.reason === "withheld" ? "it differs from mcp.lock" : "mcp.lock does not pin it";
      return {
        jsonrpc: "2.0",
        id: message["id"] as Json,
        error: {
          code: REFUSED_CODE,
          message: `stanchit run withheld ${refusal.noun} ${JSON.stringify(refusal.item)} of ${this.options.server}: ${why}`,
          data: { stanchit: { reason: refusal.reason, kind: refusal.noun, name: refusal.item } },
        },
      };
    }
    if (key !== undefined) this.pending.set(key, { id: message["id"] as Json, method, filtered: FILTERED_METHODS.has(method) });
    return undefined;
  }

  private refusal(method: string, params: unknown): Refusal | undefined {
    const fields = isObject(params) ? params : {};
    if (method === "tools/call") return this.named("tools", fields["name"]);
    if (method === "prompts/get") return this.named("prompts", fields["name"]);
    if (method === "completion/complete") return this.completionRefusal(fields["ref"]);
    if (method !== "resources/read" || typeof fields["uri"] !== "string") return undefined;
    return this.readRefusal(fields["uri"]);
  }

  /** A tool or prompt named by a call, a get or a completion: refused when the lock does not pin it, or a listing withheld it. */
  private named(list: ListName, item: unknown): Refusal | undefined {
    if (typeof item !== "string") return undefined;
    if (!this.pinned[list].has(item)) return { noun: LISTS[list].noun, item, reason: "unpinned" };
    if (this.withheld[list].has(item)) return { noun: LISTS[list].noun, item, reason: "withheld" };
    return undefined;
  }

  /**
   * A completion names a prompt or a resource template, and the server runs its completion for
   * that item, so it is held to what a get or a read of it would be: a prompt as `prompts/get` is,
   * and a template refused when a listing withheld it, by any spelling of it, or when a read of the
   * URI it names would be.
   */
  private completionRefusal(ref: unknown): Refusal | undefined {
    if (!isObject(ref)) return undefined;
    if (ref["type"] === "ref/prompt") return this.named("prompts", ref["name"]);
    if (ref["type"] !== "ref/resource" || typeof ref["uri"] !== "string") return undefined;
    const uri = ref["uri"];
    const canonical = canonicalTemplate(uri);
    const withheld = [...this.withheld.resourceTemplates.keys()].some((template) => template === uri || canonicalTemplate(template) === canonical);
    if (withheld) return { noun: LISTS.resourceTemplates.noun, item: uri, reason: "withheld" };
    const read = this.readRefusal(uri);
    return read === undefined ? undefined : { ...read, noun: LISTS.resourceTemplates.noun };
  }

  /**
   * Deny only: a server hands out links to resources it never lists, and those are not refused. A
   * resource a listing withheld is, and so is a URI only a withheld template matches, each judged
   * as sent and again in canonical form (`canonicalUri`), since a server that reads `FILE:///x` or
   * `file:///%78` as `file:///x` serves the same resource. A URI that does not parse cannot be put
   * in that form, so while anything is withheld it is refused unless the lock approves it as sent.
   */
  private readRefusal(uri: string): Refusal | undefined {
    const withheldResources = [...this.withheld.resources.keys()];
    const withheldTemplates = [...this.withheld.resourceTemplates.keys()];
    if (withheldResources.length === 0 && withheldTemplates.length === 0) return undefined;
    const refused: Refusal = { noun: LISTS.resources.noun, item: uri, reason: "withheld" };
    const approvedResources = [...this.pinned.resources].filter((resource) => !this.withheld.resources.has(resource));
    const approvedTemplates = [...this.pinned.resourceTemplates].filter((template) => !this.withheld.resourceTemplates.has(template));
    const canonical = canonicalUri(uri);
    if (canonical === undefined) {
      return approvedResources.includes(uri) || approvedTemplates.some((template) => templateMatches(template, uri)) ? undefined : refused;
    }
    const spellings = [
      { uri, resource: (key: string) => key, template: (key: string) => key },
      { uri: canonical, resource: (key: string) => canonicalUri(key) ?? key, template: canonicalTemplate },
    ];
    for (const spelling of spellings) {
      if (withheldResources.some((resource) => spelling.resource(resource) === spelling.uri)) return refused;
      if (!withheldTemplates.some((template) => templateMatches(spelling.template(template), spelling.uri))) continue;
      const approved =
        approvedResources.some((resource) => spelling.resource(resource) === spelling.uri) || approvedTemplates.some((template) => templateMatches(spelling.template(template), spelling.uri));
      if (!approved) return refused;
    }
    return undefined;
  }

  /** A message from the server: `as sent`, a replacement written out again, or nothing at all. */
  private serverMessage(message: JsonObject): JsonObject | "as sent" | undefined {
    const hasResult = Object.hasOwn(message, "result");
    if (!hasResult && !Object.hasOwn(message, "error")) return "as sent";
    const key = idKey(message["id"]);
    const pending = key === undefined ? undefined : this.pending.get(key);
    if (pending === undefined) {
      if (!hasResult) return "as sent";
      this.options.report({ event: "dropped", reason: `the server answered request ${JSON.stringify(message["id"])}, which the client has not sent or has had answered`, failed: [] });
      return undefined;
    }
    this.pending.delete(key!);
    if (!pending.filtered || !hasResult) return "as sent";
    if (Object.hasOwn(message, "error")) return this.unreadable(message["id"]!, pending.method, "it carries both a result and an error");
    const result = message["result"];
    if (!isObject(result)) return this.unreadable(message["id"]!, pending.method, "its result is not an object");

    const list = LIST_BY_METHOD.get(pending.method);
    if (list === undefined) return { ...message, result: this.instructions(pending.method, result) };
    const read = readListItems(list, result);
    if ("problem" in read) return this.unreadable(message["id"]!, pending.method, read.problem);
    return { ...message, result: { ...result, [LISTS[list].field]: this.filter(pending.method, list, read.items) } };
  }

  private instructions(method: string, result: JsonObject): JsonObject {
    if (!Object.hasOwn(result, "instructions")) return result;
    const check = checkInstructions(this.options.lock, this.options.server, result["instructions"]);
    if (check.approved) return result;
    this.withholdReport({ event: "withheld", method, noun: "instructions", listed: 1, items: [{ item: "instructions", why: "changed" }], findings: findings(check.changes) });
    const { instructions: _withheld, ...rest } = result;
    return rest;
  }

  private filter(method: string, list: ListName, items: Json[]): Json[] {
    const check = checkListing(this.options.lock, this.options.server, list, items);
    const withheld = this.withheld[list];
    for (const verdict of check.verdicts) {
      if (verdict.key === "") continue;
      if (verdict.approved) withheld.delete(verdict.key);
      else withheld.set(verdict.key, verdict.why ?? "changed");
    }
    const out = items.filter((_, index) => check.verdicts[index]!.approved);
    const taken = check.verdicts.filter((verdict) => !verdict.approved);
    if (taken.length > 0) {
      this.withholdReport({
        event: "withheld",
        method,
        noun: LISTS[list].noun,
        listed: items.length,
        items: taken.map((verdict) => ({ item: verdict.key, why: verdict.why ?? "changed", ...(verdict.reason === undefined ? {} : { reason: verdict.reason }) })),
        findings: findings(check.changes),
      });
    }
    return out;
  }

  /** Reported once per distinct listing: a client lists again after every change, and on every session. */
  private withholdReport(event: Extract<RelayEvent, { event: "withheld" }>): void {
    const key = createHash("sha256").update(JSON.stringify([event.method, event.items, event.findings])).digest("hex");
    if (this.reported.has(key)) return;
    this.reported.add(key);
    if (this.reported.size > REMEMBERED) this.reported.delete(this.reported.values().next().value!);
    this.options.report(event);
  }

  private unreadable(id: Json, method: string, reason: string): JsonObject {
    this.options.report({ event: "unreadable", method, reason });
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: UNREADABLE_CODE,
        message: `stanchit run could not read ${this.options.server}'s answer to ${method}, so it was not passed on: ${reason}`,
        data: { stanchit: { reason: "unreadable", method } },
      },
    };
  }

  /** A line from the server that is not passed on, and, when it could have been an answer, an error for each filtered request waiting. */
  private drop(reason: string, couldAnswer: boolean): RelayOutput {
    const toClient: Buffer[] = [];
    const failed: string[] = [];
    for (const [key, pending] of [...this.pending]) {
      if (!couldAnswer || !pending.filtered) continue;
      this.pending.delete(key);
      failed.push(pending.method);
      toClient.push(
        line({
          jsonrpc: "2.0",
          id: pending.id,
          error: {
            code: UNREADABLE_CODE,
            message: `stanchit run could not read ${this.options.server}'s answer to ${pending.method}, so it was not passed on: ${reason}`,
            data: { stanchit: { reason: "unreadable", method: pending.method } },
          },
        }),
      );
    }
    this.options.report({ event: "dropped", reason, failed });
    return { toServer: [], toClient };
  }
}

/**
 * A byte stream cut into lines at `\n`, each handed over without it. A line longer than `max` is
 * not kept: what arrives of it is counted and thrown away until its newline, and `tooLong` is told
 * its length.
 */
export class LineSplitter {
  private parts: Buffer[] = [];
  private size = 0;
  private skipping = false;

  constructor(
    private readonly max: number,
    private readonly onLine: (line: Buffer) => void,
    private readonly tooLong: (bytes: number) => void,
  ) {}

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(0x0a, start);
      if (end === -1) {
        this.take(chunk.subarray(start));
        return;
      }
      this.take(chunk.subarray(start, end));
      const [parts, size, skipping] = [this.parts, this.size, this.skipping];
      this.parts = [];
      this.size = 0;
      this.skipping = false;
      if (skipping) this.tooLong(size);
      else this.onLine(Buffer.concat(parts, size));
      start = end + 1;
    }
  }

  /** What was left without a newline when the stream ended: its bytes, or its length when it was too long to keep. */
  end(): { rest?: Buffer; tooLong?: number } {
    const [parts, size, skipping] = [this.parts, this.size, this.skipping];
    this.parts = [];
    this.size = 0;
    this.skipping = false;
    if (size === 0) return {};
    return skipping ? { tooLong: size } : { rest: Buffer.concat(parts, size) };
  }

  private take(part: Buffer): void {
    if (part.length === 0) return;
    this.size += part.length;
    if (this.skipping) return;
    if (this.size > this.max) {
      this.skipping = true;
      this.parts = [];
      return;
    }
    this.parts.push(part);
  }
}
