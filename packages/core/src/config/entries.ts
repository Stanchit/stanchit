/**
 * The server entries a client's config file holds, read as they are written, nothing expanded.
 *
 * There is no cross-client standard -- the proposal for one is still a discussion thread -- so
 * this supports the shapes that ship: a `mcpServers` map (Claude Code, Claude Desktop, Cursor,
 * Copilot, Windsurf, Gemini CLI, Roo Code, Kiro, Amazon Q, Cline, Devin, Antigravity), VS Code's `servers` map,
 * which is the same idea under a different key with a few extra fields, Zed's `context_servers`
 * and Codex's `mcp_servers`. Each client's own entry shape is read into the shared one in `shapes.ts`.
 *
 * Nothing here reads the environment, so the CLI, which goes on to fill placeholders and start
 * the server, and the control plane, which reads a repository's files from their text and starts
 * nothing, read an entry alike.
 */
import { z } from "zod";
import type { ClientKind } from "../lock/types";
import { configuredScopes } from "./access";
import { FROM_ENVIRONMENT, type FromEnvironment, shapeEntry } from "./shapes";
import type { ConfiguredTransport } from "./types";

/** Lenient on purpose: unknown keys are another client's extension, not our problem. */
const serverEntrySchema = z.looseObject({
  type: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  envFile: z.string().optional(),
  headersHelper: z.string().optional(),
  oauth: z
    .looseObject({
      clientId: z.string().optional(),
      clientSecret: z.string().optional(),
      issuer: z.string().optional(),
      scope: z.string().optional(),
      // A list for Gemini CLI, and one string of them for Claude Code: refused as a string, every
      // server that named its scopes there was skipped as no server definition, and not audited.
      scopes: z.union([z.array(z.string()), z.string()]).optional(),
    })
    .optional(),
});

/**
 * One server entry in the shared shape, as `serverEntrySchema` accepts it. Written out rather than
 * inferred from the schema, so that the published types do not depend on zod's.
 */
export interface ServerEntry {
  [key: string]: unknown;
  type?: string;
  command?: string;
  args?: Array<string | number | boolean>;
  env?: Record<string, string | number | boolean | null>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string | number | boolean>;
  envFile?: string;
  headersHelper?: string;
  oauth?: { [key: string]: unknown; clientId?: string; clientSecret?: string; issuer?: string; scope?: string; scopes?: string[] | string };
  /** Codex's values taken from the environment by a variable's name: see `FROM_ENVIRONMENT`. */
  [FROM_ENVIRONMENT]?: FromEnvironment;
  /** The OAuth scopes the entry has its client ask for, wherever that client reads them: see `configuredScopes`. */
  [ASKED_SCOPES]?: string[];
}

/** A symbol, so that no config file can set it. */
export const ASKED_SCOPES = Symbol("askedScopes");

export function scalarsToStrings(record: Record<string, string | number | boolean | null> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    // VS Code uses `null` to mean "remove this variable", so it contributes no key.
    if (value === null) continue;
    out[key] = String(value);
  }
  return out;
}

/**
 * A definition as its file writes it, nothing expanded: what the lock writes down for it, and for
 * one the CLI will not run. The same reading the CLI's `resolveTransport` makes, so a server
 * skipped today and one that fails to answer tomorrow are written down alike. Undefined when the
 * entry names no transport that can be read (see `declaredTransport`).
 */
export function writtenTransport(entry: ServerEntry): ConfiguredTransport | undefined {
  const declared = entry.type === "streamable-http" ? "http" : entry.type;
  // Names only: what a value would be is not known, and the lock records the names.
  const fromEnvironment = entry[FROM_ENVIRONMENT];
  if (declared === "ws") return undefined;
  if (declared === "http" || declared === "sse" || (declared === undefined && entry.url !== undefined)) {
    if (entry.url === undefined) return undefined;
    const headers = { ...scalarsToStrings(entry.headers), ...Object.fromEntries(Object.keys(fromEnvironment?.headers ?? {}).map((name) => [name, ""])) };
    const scopes = entry[ASKED_SCOPES];
    return { type: declared === "sse" ? "sse" : "http", url: entry.url, asWritten: { url: entry.url }, headers, ...(scopes === undefined ? {} : { askedScopes: scopes }) };
  }
  if (entry.command === undefined) return undefined;
  const args = (entry.args ?? []).map((argument) => String(argument));
  return {
    type: "stdio",
    command: entry.command,
    args,
    asWritten: { command: entry.command, args, ...(entry.cwd ? { cwd: entry.cwd } : {}) },
    env: { ...Object.fromEntries((fromEnvironment?.env ?? []).map((name) => [name, ""])), ...scalarsToStrings(entry.env) },
    cwd: entry.cwd,
  };
}

/**
 * The transport an entry declares, as `writtenTransport` reads it, or why it has none that can be
 * audited. None of these depends on the environment: a WebSocket transport, which the MCP
 * specification does not define, an HTTP one without a URL, or a stdio one without a command.
 */
export function declaredTransport(entry: ServerEntry): { transport: ConfiguredTransport } | { unsupported: string } {
  const declared = entry.type === "streamable-http" ? "http" : entry.type;
  if (declared === "ws") {
    // No WebSocket transport exists in the current SDK, and the spec defines only stdio and
    // Streamable HTTP. Saying so beats a connection error that looks like the server is down.
    return { unsupported: "WebSocket transport is not supported by the MCP specification or the SDK" };
  }
  if (declared === "http" || declared === "sse" || (declared === undefined && entry.url !== undefined)) {
    if (entry.url === undefined) return { unsupported: `transport "${declared}" needs a url` };
  } else if (entry.command === undefined) {
    return { unsupported: "stdio server has no command" };
  }
  const transport = writtenTransport(entry);
  // Unreachable: writtenTransport reads none in exactly the cases refused above.
  if (transport === undefined) return { unsupported: "it names no transport" };
  return { transport };
}

/**
 * Which key a config file keeps its servers under. VS Code uses `servers`; everyone else uses
 * `mcpServers`. A file named explicitly with `--config` could be either, and guessing wrong
 * produced an empty audit that still exited 0 -- a silent pass over an unaudited project.
 */
export function detectMapKey(raw: unknown): "mcpServers" | "servers" | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of ["mcpServers", "servers"] as const) {
    if (typeof record[key] === "object" && record[key] !== null) return key;
  }
  return undefined;
}

/** The key a client keeps its servers under. */
export type MapKey = "mcpServers" | "servers" | "context_servers" | "mcp_servers";

export const CLIENT_MAP_KEY: Record<ClientKind, MapKey> = {
  "claude-code": "mcpServers",
  "claude-desktop": "mcpServers",
  vscode: "servers",
  cursor: "mcpServers",
  copilot: "mcpServers",
  windsurf: "mcpServers",
  zed: "context_servers",
  codex: "mcp_servers",
  "gemini-cli": "mcpServers",
  "roo-code": "mcpServers",
  kiro: "mcpServers",
  "amazon-q": "mcpServers",
  cline: "mcpServers",
  devin: "mcpServers",
  antigravity: "mcpServers",
  generic: "mcpServers",
  manual: "mcpServers",
};

/**
 * One entry of a server map: the entry in the shared shape, or why it is not read.
 *
 * `unsupported` is a definition the client would start, which cannot be audited, and the reason
 * says why; `invalid` is not a server definition the client would read, or a name the lock cannot
 * key a server by.
 */
export type ReadEntry = { name: string; entry: ServerEntry } | { name: string; unsupported: string } | { name: string; invalid: string };

/** Each entry of `client`'s server map under `mapKey` in a parsed config file, in the file's order. */
export function* readServerEntries(raw: unknown, mapKey: MapKey, client: ClientKind): Generator<ReadEntry, void, undefined> {
  if (typeof raw !== "object" || raw === null) return;
  const map = (raw as Record<string, unknown>)[mapKey];
  if (typeof map !== "object" || map === null) return;

  for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
    /*
     * The lock keys servers by name, and a name of `__proto__` does not survive being a key: the
     * server would run and be missing from the lock, so adding one was a change nothing reported.
     */
    if (name === "__proto__") {
      yield { name, invalid: "a server cannot be named __proto__; rename it" };
      continue;
    }
    const shaped = shapeEntry(client, value);
    if ("unsupported" in shaped) {
      yield { name, unsupported: shaped.unsupported };
      continue;
    }
    if ("invalid" in shaped) {
      yield { name, invalid: `entry is not a server definition: ${shaped.invalid}` };
      continue;
    }
    const parsed = serverEntrySchema.safeParse(shaped.entry);
    if (!parsed.success) {
      yield { name, invalid: `entry is not a server definition: ${parsed.error.issues[0]?.message ?? "unknown"}` };
      continue;
    }
    const entry: ServerEntry = parsed.data;
    if (shaped.fromEnvironment) entry[FROM_ENVIRONMENT] = shaped.fromEnvironment;
    // From the entry as the file writes it: shaping keeps only what starts a server.
    const scopes = configuredScopes(client, value);
    if (scopes.length > 0) entry[ASKED_SCOPES] = scopes;
    yield { name, entry };
  }
}
