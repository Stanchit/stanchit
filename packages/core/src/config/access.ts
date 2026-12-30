/**
 * What a server's configuration says about what it reaches, beyond how it is started: the OAuth
 * scopes a client is told to ask for, and the addresses its variables hold.
 *
 * Neither is in `mcp.lock`, which says how a server is reached and what it declares. They are for a
 * control plane's access map, which otherwise knows only that a server is given `DATABASE_URL` and
 * not which database that is, and that one is signed in to and not for what.
 *
 * Scopes are names a config writes to be read by an authorization server, and hold no secret. A
 * variable's value may be one, so an address is taken from it only when the caller asks, and then
 * only the parts that say where: a scheme, a host, a port, and a database's name. Never the user, the
 * password, a query or a web address's path, which is where services put tokens. Whatever cannot be
 * told apart from a password is left out whole: a missed address is a blank on a map, and a leaked
 * one is in somebody's database.
 */
import type { ClientKind } from "../lock/types";
import { redactArgs } from "../lock/credentials";
import type { ConfiguredTransport } from "./types";

/** Where a variable's value points, without the credentials in it: `postgresql://db.internal:5432/orders`. */
export interface VariableTarget {
  variable: string;
  address: string;
}

/** What is sent beside a server for the access map. */
export interface AccessHints {
  scopes?: string[];
  targets?: VariableTarget[];
}

const MAX_SCOPES = 100;
const MAX_SCOPE = 200;
const MAX_TARGETS = 50;
const MAX_HOST = 253;

/** A scope as RFC 6749 (3.3) writes one: printable ASCII but a space, `"` and `\`. */
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The scopes in a value that is a list of them, or one string of them apart by spaces. */
function scopesIn(value: unknown): string[] {
  const written = typeof value === "string" ? value.split(/\s+/) : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  // A placeholder names no scope until a client fills it, which nothing here does.
  const named = written.filter((scope) => scope.length <= MAX_SCOPE && SCOPE.test(scope) && !scope.includes("${"));
  return [...new Set(named)].sort().slice(0, MAX_SCOPES);
}

/**
 * The scopes one entry of a client's config tells it to ask for, where that client reads them:
 *
 * - Claude Code: `oauth.scopes`, one string of them apart by spaces (2.1.325's bundle).
 * - Codex: `scopes`, a list (0.180.0, `codex-rs/config/src/mcp_types.rs`).
 * - Cursor: `auth.scopes`, a list (cursor.com/docs/mcp).
 * - Gemini CLI: `oauth.scopes`, a list (its `docs/tools/mcp-server.md`).
 *
 * Any other client's are not read, rather than read from a field it may ignore. Asked for is not
 * granted: what the person agreed to is in the client's own store, which nothing here opens.
 */
export function configuredScopes(client: ClientKind, entry: unknown): string[] {
  if (!isRecord(entry)) return [];
  const inside = (key: string) => (isRecord(entry[key]) ? (entry[key] as Record<string, unknown>)["scopes"] : undefined);
  switch (client) {
    case "claude-code":
    case "gemini-cli":
      return scopesIn(inside("oauth"));
    case "cursor":
      return scopesIn(inside("auth"));
    case "codex":
      return scopesIn(entry["scopes"]);
    default:
      return [];
  }
}

/** What a configured server gives an access map: its scopes, and where its variables point if `targets`. Nothing when it gives neither. */
export function accessHints(transport: ConfiguredTransport, options: { targets: boolean }): AccessHints | undefined {
  const scopes = transport.type === "stdio" ? undefined : transport.askedScopes;
  // As the file writes them, never as filled: what this run's environment holds is not where the agent's server points.
  const targets = options.targets && transport.type === "stdio" ? variableTargets(transport.asWritten?.env ?? transport.env) : [];
  if ((scopes === undefined || scopes.length === 0) && targets.length === 0) return undefined;
  return { ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}), ...(targets.length > 0 ? { targets } : {}) };
}

/** Schemes whose path is a database's name, and so says which one: a web address's path is dropped instead. */
const DATABASE_SCHEMES = new Set(["postgres", "postgresql", "mysql", "mariadb", "mongodb", "mongodb+srv", "redis", "rediss", "mssql", "sqlserver", "clickhouse", "cockroachdb", "snowflake", "amqp", "amqps"]);
const WEB_SCHEMES = new Set(["http", "https", "ws", "wss"]);

/** Each host of an authority, with its port: a name, an IPv4 address or a bracketed IPv6 one. */
const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?)(?::\d{1,5})?$/;
const DATABASE = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Where a URL points, or nothing when it cannot be said without risk of saying part of a password.
 *
 * Not parsed as WHATWG would: a database URL may name several hosts, which throws there, and a
 * password holding an unescaped `/`, `?` or `#` parses into a host that is the user and a path that is
 * the rest of the password. Such a URL has its `@` after where the authority seems to end, so one
 * found there means the split cannot be trusted, and the whole value is left out.
 */
function addressIn(value: string): string | undefined {
  const url = /^([a-z][a-z0-9+.-]{0,30}):\/\/(\S+)$/i.exec(value.trim());
  if (url === null) return undefined;
  const scheme = (url[1] as string).toLowerCase();
  const database = DATABASE_SCHEMES.has(scheme);
  if (!database && !WEB_SCHEMES.has(scheme)) return undefined;
  const rest = url[2] as string;
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const after = end === -1 ? "" : rest.slice(end);
  if (after.includes("@")) return undefined;
  const hosts = authority.slice(authority.lastIndexOf("@") + 1).toLowerCase();
  if (hosts.length > MAX_HOST || hosts === "" || !hosts.split(",").every((host) => HOST.test(host))) return undefined;
  // `redis://s3cret` and `postgres://user:pass` with no `@`: a lone word that is a password as easily as a host.
  if (!authority.includes("@") && !/[.:[]/.test(hosts) && hosts !== "localhost" && !after.startsWith("/")) return undefined;
  const name = database ? /^\/([^/?#]+)/.exec(after)?.[1] : undefined;
  const address = `${scheme}://${hosts}${name !== undefined && DATABASE.test(name) ? `/${name}` : ""}`;
  // The rules that keep a credential out of the lock have the last word: a token used as a host or a name is not sent.
  return redactArgs([address])[0] === address ? address : undefined;
}

/** `PGHOST`, `DB_HOST`, `POSTGRES_HOSTNAME`: a host in a variable of its own, with its port and database beside it. */
const HOST_VARIABLE = /^(.*?)HOST(?:NAME)?$/;

/**
 * The variables of a server whose value, as its config writes it, says where something is. A value
 * that is a placeholder says nothing: what fills it is the environment the agent runs in, and the one
 * reading this is another.
 */
export function variableTargets(env: Readonly<Record<string, string>>): VariableTarget[] {
  const targets: VariableTarget[] = [];
  const literal = (name: string): string | undefined => {
    const value = Object.hasOwn(env, name) ? env[name]?.trim() : undefined;
    return value === undefined || value === "" || /\$\{|\$[A-Za-z_]|%[A-Za-z_]\w*%/.test(value) ? undefined : value;
  };
  for (const variable of Object.keys(env).sort()) {
    const value = literal(variable);
    if (value === undefined) continue;
    let address = addressIn(value);
    const prefix = address === undefined ? HOST_VARIABLE.exec(variable)?.[1] : undefined;
    if (prefix !== undefined && value.length <= MAX_HOST && HOST.test(value.toLowerCase())) {
      const port = literal(`${prefix}PORT`);
      const name = ["DATABASE", "DBNAME", "DB", "NAME"].map((suffix) => literal(`${prefix}${suffix}`)).find((found) => found !== undefined && DATABASE.test(found));
      const host = `${value.toLowerCase()}${port !== undefined && /^\d{1,5}$/.test(port) && !/:\d+$/.test(value) ? `:${port}` : ""}${name === undefined ? "" : `/${name}`}`;
      if (redactArgs([host])[0] === host) address = host;
    }
    if (address !== undefined) targets.push({ variable, address });
    if (targets.length === MAX_TARGETS) break;
  }
  return targets;
}
