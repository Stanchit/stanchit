/** Turning what a server sent into the stable, reviewable form the lock stores. */
import { pathOptions, redactArgs, redactCommand, redactCwd, redactPath, splitUrl } from "./credentials";
import { alternatives, asObject, beginWalk, effectiveSchema, entriesOf, MAX_VISIT_DEPTH } from "./jsonschema";
import type { JsonObject, JsonValue, LockedAnnotations, LockedBehavior, LockedTransport } from "./types";

/**
 * Resolves the four behavioural annotations against the spec's defaults, which are not neutral:
 * an absent `readOnlyHint` means "may modify" and an absent `destructiveHint` means "may
 * destroy". A server deleting an annotation is therefore an escalation, and the lock has to be
 * able to show it as a changed value rather than a removed line. See docs/lockfile.md §4.
 *
 * `destructiveHint` and `idempotentHint` are defined to be meaningful only when `readOnlyHint`
 * is false, so a read-only tool resolves to non-destructive and idempotent regardless of what
 * it claims: a tool that changes nothing cannot destroy anything, and repeating it has no
 * additional effect.
 */
export function resolveBehavior(annotations: LockedAnnotations | undefined): LockedBehavior {
  const readOnly = annotations?.readOnlyHint ?? false;
  return {
    readOnly,
    destructive: readOnly ? false : (annotations?.destructiveHint ?? true),
    idempotent: readOnly ? true : (annotations?.idempotentHint ?? false),
    openWorld: annotations?.openWorldHint ?? true,
  };
}

/** True when `next` claims any power `previous` did not. */
export function isEscalation(previous: LockedBehavior, next: LockedBehavior): boolean {
  return (
    (previous.readOnly && !next.readOnly) ||
    (!previous.destructive && next.destructive) ||
    (previous.idempotent && !next.idempotent) ||
    (!previous.openWorld && next.openWorld)
  );
}

/*
 * Keywords whose value is a schema or a list of schemas, and keywords whose value maps names to
 * schemas. Only these are walked; every other value is data, kept as the server wrote it.
 *
 * A `required` array inside a `const` or a `default` is part of a value the model is shown, and
 * its order is the server's to choose: sorting it there made `["backup", "delete"]` and
 * `["delete", "backup"]` compare as the same. That was fixed by naming the five keywords that hold
 * values, which left every keyword nobody had named -- `x-default`, `x-examples`, any vendor's
 * extension -- walked as a schema and sorted the same way. A list of what is a schema does not
 * have that gap: a keyword this has never heard of is data, which is what an unknown keyword is.
 */
const SCHEMA_KEYWORDS = new Set([
  "items", "prefixItems", "additionalItems", "contains", "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
  "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "propertyNames", "contentSchema",
]);
/** Keywords whose value maps names to schemas: the keys are names, never keywords. */
const NAMED_SCHEMAS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);

/**
 * Sorts the `required` keyword's array. Member order there is semantically insignificant and is
 * the most common source of diffs that mean nothing. Every other array keeps server order,
 * because order *is* significant in `prefixItems`, `allOf` and `icons`, and we only reorder where
 * we can show it is safe.
 *
 * Only where `required` is a keyword of a schema: not inside a value (`const`, `default`, `enum`,
 * `examples`, an `x-` extension), and not as the name of a property, which is a schema of its own.
 */
export function normalizeSchema(value: JsonValue): JsonValue {
  return normalizeNode(value, false);
}

function normalizeNode(value: JsonValue, namesOnly: boolean): JsonValue {
  if (Array.isArray(value)) return value.map((member) => normalizeNode(member, false));
  if (value === null || typeof value !== "object") return value;

  // No prototype, so a member named `__proto__` is kept (see toJson in canonical.ts).
  const out = Object.create(null) as JsonObject;
  for (const [key, member] of Object.entries(value)) {
    if (namesOnly) {
      out[key] = normalizeNode(member, false);
      continue;
    }
    if (key === "required" && Array.isArray(member) && member.every((entry) => typeof entry === "string")) {
      out[key] = [...(member as string[])].sort();
      continue;
    }
    if (NAMED_SCHEMAS.has(key)) out[key] = normalizeNode(member, true);
    else if (SCHEMA_KEYWORDS.has(key)) out[key] = normalizeNode(member, false);
    else out[key] = member;
  }
  return out;
}

/**
 * Finds input properties carrying an `x-mcp-header` annotation, which mirrors the argument's
 * value into an `Mcp-Param-*` HTTP header on Streamable HTTP, where proxies and WAFs can read
 * it. A server adding this to an existing parameter redirects that argument's data with no
 * visible change to the tool's signature, so it gets its own line in the lock.
 *
 * `$ref` and `allOf` are resolved first. Schema generators put properties behind `$defs` as a
 * matter of course, and a scan that only read literal nodes found nothing in those -- which is
 * the worst outcome for a field whose entire purpose is to move data somewhere new.
 */
export function extractHeaderParams(schema: JsonValue): string[] {
  const found: string[] = [];
  /*
   * Bounded twice. A `$ref` already on the way down is not followed again: a definition whose
   * properties point back at it was walked once per property per level, P^12 calls, so a
   * 200-byte schema held `check` for minutes on a blocked event loop that no timeout could
   * interrupt. Headers inside a recursion are the ones its first pass already found. And a hard
   * ceiling on visits, which leaves a marker in the lock rather than an incomplete list that
   * looks complete.
   */
  let budget = MAX_HEADER_VISITS;
  /*
   * And a ceiling on what the walks read, which counting walks did not bound: each walk reads every
   * property and branch of the node it reaches, so a root of N properties that each lead back to it
   * is N walks of N reads. Past it, a marker of its own. The ceiling is what the walk ceiling
   * allows if every node it reaches has fifty members, so the answer -- which is part of the
   * tool's digest -- is the one it always was for every schema that is not built to do this.
   */
  let reads = 0;

  const walk = (node: JsonValue, path: string[], depth: number, refsOnPath: ReadonlySet<string>): void => {
    if (depth > MAX_VISIT_DEPTH) return;
    if (budget <= 0) return;
    budget -= 1;
    const object = effectiveSchema(node, schema);
    if (!object) return;

    // A walk that would return at once is not started: the same answer, without building its path.
    const descend = (): boolean => budget > 0 && depth + 1 <= MAX_VISIT_DEPTH;

    const properties = asObject(object["properties"]);
    if (properties) {
      for (const [name, child] of entriesOf(properties)) {
        if (++reads > MAX_HEADER_READS) return;
        const resolved = effectiveSchema(child, schema);
        if (!resolved) continue;
        const header = resolved["x-mcp-header"];
        if (typeof header === "string" && header.length > 0) found.push(`${[...path, name].join(".")} -> ${header}`);
        const ref = asObject(child)?.["$ref"];
        if (typeof ref === "string" && refsOnPath.has(ref)) continue;
        if (!descend()) continue;
        walk(child, [...path, name], depth + 1, typeof ref === "string" ? new Set([...refsOnPath, ref]) : refsOnPath);
      }
    }

    // A parameter reachable only through one branch of an `anyOf` is still reachable.
    for (const branch of alternatives(object)) {
      if (++reads > MAX_HEADER_READS) return;
      const ref = asObject(branch.schema)?.["$ref"];
      if (typeof ref === "string" && refsOnPath.has(ref)) continue;
      if (!descend()) continue;
      walk(branch.schema, path, depth + 1, typeof ref === "string" ? new Set([...refsOnPath, ref]) : refsOnPath);
    }
  };

  const rootRef = asObject(schema)?.["$ref"];
  beginWalk(schema);
  walk(schema, [], 0, new Set(typeof rootRef === "string" ? [rootRef] : []));
  if (budget <= 0) found.push(`(schema too large to scan for headers past ${MAX_HEADER_VISITS} nodes)`);
  if (reads > MAX_HEADER_READS) found.push(`(schema too large to scan for headers past ${MAX_HEADER_READS} reads)`);
  return [...new Set(found)].sort();
}

/** How many schema nodes the header scan visits before it stops and says so. */
export const MAX_HEADER_VISITS = 20_000;
/** How many properties and branches the header scan reads, across every visit, before it stops and says so. */
export const MAX_HEADER_READS = 50 * MAX_HEADER_VISITS;

/** Drops `_meta` keys under any ignored prefix. Returns undefined when nothing is left to pin. */
export function stripIgnoredMeta(meta: JsonValue | undefined, ignoredPrefixes: readonly string[]): JsonObject | undefined {
  if (meta === null || meta === undefined || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const out = Object.create(null) as JsonObject;
  for (const [key, value] of Object.entries(meta)) {
    if (ignoredPrefixes.some((prefix) => key.startsWith(prefix))) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Strips the query string: query strings routinely carry tokens, and the lock is committed. */
export function sanitizeUrl(raw: string): string {
  /*
   * A placeholder (`${HOST}`, `${PORT}`) is kept exactly as written. Parsing first lowercased a
   * placeholder in the host, so the lock named a variable the config never used, and failed on one
   * in the port, which wrote the address raw, query string and all.
   */
  if (raw.includes("${")) return sanitizeText(raw);
  try {
    const url = new URL(raw);
    url.search = "";
    url.hash = "";
    /*
     * `https://alice:s3cr3t@host/mcp` survived this untouched, because `toString()` keeps
     * userinfo. The query string was stripped on the grounds that credentials usually sit there;
     * userinfo is the one place a credential sits by definition.
     */
    url.username = "";
    url.password = "";
    // A hosted server whose address embeds the key keeps it in the path, past both of the above.
    // On a code host or a disk, a segment shaped like one is read as it is in an argument (pathOptions).
    url.pathname = redactPath(url.pathname, pathOptions(url.protocol, url.hostname));
    return url.toString();
  } catch {
    return sanitizeText(raw);
  }
}

/**
 * The same, as text, for an address a URL parser cannot or should not normalize.
 *
 * The userinfo ran to the first `@`, so `http://admin:pw@rest@${HOST}/mcp` was written as
 * `http://rest@${HOST}/mcp`, part of the password and all; it runs to the last one before the
 * path now, as a parser reads it (see splitUrl).
 */
function sanitizeText(raw: string): string {
  const parts = splitUrl(raw);
  if (!parts) return raw.split(/[?#]/)[0] ?? raw;
  return `${parts.scheme}${parts.host}${parts.path ? redactPath(parts.path, pathOptions(parts.scheme, parts.host)) : ""}`;
}

/**
 * A locked transport with today's redaction applied over it.
 *
 * Redaction gets stronger from one release to the next, and a lock written by an earlier one can
 * hold a credential this one leaves out. Comparing the two as they stand reported the server as
 * reached differently, which it was not. A transport that matches the fresh one once this is
 * applied differs only in what is now left out; see the diff engine's use of it.
 */
export function redactTransport(transport: LockedTransport): LockedTransport {
  if (transport.type !== "stdio") return { ...transport, url: sanitizeUrl(transport.url) };
  return {
    ...transport,
    command: redactCommand(transport.command),
    ...(transport.args === undefined ? {} : { args: redactArgs(transport.args) }),
    ...(transport.cwd === undefined ? {} : { cwd: redactCwd(transport.cwd) }),
  };
}

/**
 * Recorded launch environment values with today's redaction applied over them, for the same reason
 * as `redactTransport`: the collector records each value as `redactArgs` leaves it.
 */
export function redactLaunchEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, redactArgs([value])[0] ?? value]));
}
