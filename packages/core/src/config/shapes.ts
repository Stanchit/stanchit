/**
 * Each client's own server entry, read into the shared shape (`entries.ts`): `type`, `command`,
 * `args`, `env`, `cwd`, `url` and `headers`.
 *
 * The clients read before these all write that shape, so their entries pass through as they are.
 * The others name things differently, pick a transport differently when `type` is missing, or
 * keep fields the shared shape does not have, and each is read here the way its own source reads
 * it. Only the fields the client itself uses are taken, so a key another client gives a meaning
 * to (`envFile`, `headersHelper`, `oauth`) means nothing in a file whose client ignores it.
 */
import type { ClientKind } from "../lock/types";

/**
 * Values Codex takes from the environment by a variable's name, rather than from a placeholder in
 * a string: `env_vars`, `env_http_headers` and `bearer_token_env_var`. Kept apart from the entry's
 * strings, which Codex never expands, so a `${...}` written in one of those stays text. A symbol,
 * so that no config file can set it.
 */
export const FROM_ENVIRONMENT = Symbol("fromEnvironment");

export interface FromEnvironment {
  /** Variables passed to a stdio server under their own names (`env_vars`). */
  env?: string[];
  /** Headers whose value is a variable's, after a fixed prefix (`env_http_headers`; `bearer_token_env_var` as `Authorization`). */
  headers?: Record<string, { variable: string; prefix: string }>;
}

export type Shaped =
  | { entry: unknown; fromEnvironment?: FromEnvironment }
  /** A definition the client would start, which this tool cannot audit; the reason says why. */
  | { unsupported: string }
  /** Not a server definition the client would read. */
  | { invalid: string };

type Shaper = (value: Record<string, unknown>) => Shaped;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Fields that are present, so an absent one stays absent rather than becoming `undefined`. A
 * `null` is absent too: Zed reads `"env": null` as no environment.
 */
function present(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null));
}

const stdio = (value: Record<string, unknown>, fields: { cwd?: boolean } = {}) =>
  present({ type: "stdio", command: value["command"], args: value["args"], env: value["env"], ...(fields.cwd ? { cwd: value["cwd"] } : {}) });

const remote = (type: "http" | "sse", url: unknown, headers: unknown) => present({ type, url, headers });

/**
 * Zed: `context_servers`, read by an untagged enum (`crates/settings_content/src/project.rs`): a
 * `command` makes it stdio, else a `url` makes it Streamable HTTP, and anything else is a server an
 * extension provides. No `cwd`: Zed starts it in the project. The nested form
 * `"command": { "path", "args", "env" }` is still read, because Zed rewrites it to the flat one on
 * every load (migration `m_2025_06_27`).
 */
const zed: Shaper = (value) => {
  const command = value["command"];
  if (isRecord(command)) {
    if (command["path"] === undefined) return { invalid: "`command` is an object without `path`" };
    return { entry: present({ type: "stdio", command: command["path"], args: command["args"], env: command["env"] }) };
  }
  if (command !== undefined) return { entry: stdio(value) };
  if (value["url"] !== undefined) return { entry: remote("http", value["url"], value["headers"]) };
  return {
    unsupported:
      "it is provided by a Zed extension, which supplies the command when Zed starts it, so the settings file does not say what runs. Add it with `command` and `args` to have it audited.",
  };
};

/** Names in Codex's `env_vars`: each a string, or `{ name, source }`. Undefined when the list is not one. */
function envVarNames(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const item of value) {
    const name: unknown = isRecord(item) ? item["name"] : item;
    if (typeof name !== "string") return undefined;
    names.push(name);
  }
  return names;
}

/**
 * Codex: `[mcp_servers.<name>]` in `config.toml` (`config/src/mcp_types.rs`). A `command` makes it
 * stdio and a `url` Streamable HTTP; both, or neither, is refused. Credentials for a remote server
 * come from variables Codex names: `bearer_token_env_var` becomes `Authorization: Bearer <value>`,
 * and each of `env_http_headers` a header with the variable's value. `http_headers` are literal.
 */
const codex: Shaper = (value) => {
  const { command, url } = value;
  if (command !== undefined && url !== undefined) return { unsupported: "it sets both `command` and `url`, which Codex refuses" };
  if (value["bearer_token"] !== undefined) return { unsupported: "it sets `bearer_token`, which Codex refuses; it reads the token from the variable `bearer_token_env_var` names" };
  if (command !== undefined) {
    const names = envVarNames(value["env_vars"]);
    if (names === undefined) return { invalid: "`env_vars` is not a list of variable names" };
    return { entry: stdio(value, { cwd: true }), ...(names.length > 0 ? { fromEnvironment: { env: names } } : {}) };
  }
  if (url === undefined) return { invalid: "it has neither `command` nor `url`" };
  if (value["http_headers_helper"] !== undefined) {
    return { unsupported: "`http_headers_helper` runs a command to produce headers, which this tool will not execute" };
  }
  const headers: NonNullable<FromEnvironment["headers"]> = {};
  const fromHeaders = value["env_http_headers"];
  if (fromHeaders !== undefined) {
    if (!isRecord(fromHeaders) || Object.values(fromHeaders).some((variable) => typeof variable !== "string")) {
      return { invalid: "`env_http_headers` is not a table of header names to variable names" };
    }
    for (const [header, variable] of Object.entries(fromHeaders)) headers[header] = { variable: variable as string, prefix: "" };
  }
  const bearer = value["bearer_token_env_var"];
  if (bearer !== undefined) {
    if (typeof bearer !== "string") return { invalid: "`bearer_token_env_var` is not a variable name" };
    headers["Authorization"] = { variable: bearer, prefix: "Bearer " };
  }
  return { entry: remote("http", url, value["http_headers"]), ...(Object.keys(headers).length > 0 ? { fromEnvironment: { headers } } : {}) };
};

/**
 * Gemini CLI: `mcpServers` in `settings.json` (`packages/core/src/tools/mcp-client.ts`). An address
 * is looked at before a command: `httpUrl` is Streamable HTTP, and `url` is too unless `type` is
 * `sse`. `tcp` is a WebSocket address.
 */
const geminiCli: Shaper = (value) => {
  if (value["httpUrl"] !== undefined) return { entry: remote("http", value["httpUrl"], value["headers"]) };
  if (value["url"] !== undefined) return { entry: remote(value["type"] === "sse" ? "sse" : "http", value["url"], value["headers"]) };
  if (value["command"] !== undefined) return { entry: stdio(value, { cwd: true }) };
  if (value["tcp"] !== undefined) return { unsupported: "WebSocket transport (`tcp`) is not supported by the MCP specification or the SDK" };
  return { invalid: "it has no `command`, `url` or `httpUrl`" };
};

/**
 * Roo Code: `mcpServers` (`src/services/mcp/McpHub.ts`). `type` is `stdio`, `sse` or
 * `streamable-http`; a `url` without one is SSE, because that is the first arm of its schema a URL
 * satisfies. A command and a URL together are refused.
 */
const rooCode: Shaper = (value) => {
  const type = value["type"];
  if (type !== undefined && type !== "stdio" && type !== "sse" && type !== "streamable-http") return { invalid: "Roo Code reads `type` as stdio, sse or streamable-http" };
  if (value["command"] !== undefined && value["url"] !== undefined) return { unsupported: "it sets both `command` and `url`, which Roo Code refuses" };
  if (value["command"] !== undefined && type !== "sse" && type !== "streamable-http") return { entry: stdio(value, { cwd: true }) };
  if (value["url"] !== undefined && type !== "stdio") return { entry: remote(type === "streamable-http" ? "http" : "sse", value["url"], value["headers"]) };
  return { invalid: "it has no `command` or `url` for its `type`" };
};

/**
 * Cline: `mcpServers`, flat or with the transport nested under `transport` as `cline mcp add` writes
 * it (`apps/vscode/src/services/mcp/schemas.ts`). `type` is `stdio`, `sse` or `streamableHttp`; a
 * `url` without one is SSE, as in its schema.
 */
const cline: Shaper = (value) => {
  const flat = isRecord(value["transport"]) ? value["transport"] : value;
  const type = flat["type"];
  if (type !== undefined && type !== "stdio" && type !== "sse" && type !== "streamableHttp") return { invalid: "Cline reads `type` as stdio, sse or streamableHttp" };
  if (flat["command"] !== undefined && (type === undefined || type === "stdio")) return { entry: stdio(flat, { cwd: true }) };
  if (flat["url"] !== undefined && type !== "stdio") return { entry: remote(type === "streamableHttp" ? "http" : "sse", flat["url"], flat["headers"]) };
  return { invalid: "it has no `command` or `url` for its `type`" };
};

/** Kiro: `mcpServers`, with the fields its documentation lists. Nothing in it says `cwd` is read. */
const kiro: Shaper = (value) => ({
  entry: present({ type: value["type"], command: value["command"], args: value["args"], env: value["env"], url: value["url"], headers: value["headers"] }),
});

/**
 * Amazon Q Developer: `mcpServers`, read as its IDE plugins read it
 * (`aws/language-servers`, `agenticChat/tools/mcp/mcpUtils.ts`): a command or a URL, not both, and
 * `type` ignored. A URL is tried as Streamable HTTP first.
 */
const amazonQ: Shaper = (value) => {
  if (value["command"] !== undefined && value["url"] !== undefined) return { unsupported: "it sets both `command` and `url`, and Amazon Q takes one or the other" };
  if (value["command"] !== undefined) return { entry: stdio(value) };
  if (value["url"] !== undefined) return { entry: remote("http", value["url"], value["headers"]) };
  return { invalid: "it has neither `command` nor `url`" };
};

/**
 * A remote server's address, which Cascade's page lets an entry write as `url` or as `serverUrl`
 * (docs.devin.ai/windsurf/plugins/cascade/mcp). The page does not say which of two different
 * addresses is used, so neither is guessed. `documentation` is whose page that is, for the reason.
 */
function addressOf(value: Record<string, unknown>, documentation: string): { address: unknown } | { unsupported: string } {
  const { url, serverUrl } = value;
  if (url !== undefined && serverUrl !== undefined && url !== serverUrl) {
    return { unsupported: `it sets \`url\` and \`serverUrl\` to different addresses, and ${documentation} documentation does not say which one it connects to` };
  }
  return { address: url ?? serverUrl };
}

/**
 * Devin: `mcpServers`, with the fields its documentation lists. A `command` is a stdio server and
 * a `url` a remote one, Streamable HTTP unless `transport` is `sse`
 * (docs.devin.ai/cli/extensibility/mcp/configuration); Cascade, Windsurf's agent, reads the same
 * user file and takes the address as `serverUrl` too (docs.devin.ai/windsurf/plugins/cascade/mcp).
 * `type` and `cwd` are not among the fields. Neither page says which of a command and an address
 * set together runs, or which of two different addresses, so neither is guessed. The OAuth fields
 * (`oauthClientId`, `oauthClientSecret`, `oauthResource`, `oauthScopes`) are for Devin's own sign-in
 * in a browser with a registered client, which is not the flow `oauth.clientSecret` starts here,
 * and are not read. `disabled` is not read either: a disabled server is one command from running,
 * and is pinned like the rest, as in every other client's file.
 */
const devin: Shaper = (value) => {
  const transport = value["transport"];
  if (transport !== undefined && transport !== "http" && transport !== "sse") return { invalid: "Devin reads `transport` as http or sse" };
  const picked = addressOf(value, "Devin's");
  if ("unsupported" in picked) return picked;
  const { address } = picked;
  if (value["command"] !== undefined && address !== undefined) {
    return { unsupported: "it sets both `command` and an address, and Devin's documentation does not say which one it starts" };
  }
  if (value["command"] !== undefined) return { entry: stdio(value) };
  if (address !== undefined) return { entry: remote(transport === "sse" ? "sse" : "http", address, value["headers"]) };
  return { invalid: "it has neither `command` nor `url`" };
};

/**
 * Antigravity: `mcpServers` in `mcp_config.json`, with the fields its documentation lists
 * (antigravity.google/docs/mcp). An entry names one transport: `command` for a stdio server, with
 * `args`, `env` and `cwd`, or `serverUrl` for a Streamable HTTP one, with `headers`. `url` is read
 * as `serverUrl`, as the page says it can be, and so is `server_url`, which Antigravity CLI reads
 * too (its CHANGELOG.md, 1.5.24). Legacy SSE, `httpUrl` and `sseUrl` are not read by it, and `type`
 * is not one of its fields. Its `oauth` is a client for a sign-in in a browser, not the flow
 * `oauth.clientSecret` starts here, and is not read; nor is `authProviderType`, which sends Google
 * credentials this tool does not have. `disabled` is not read either: a disabled server is one
 * toggle from running, and is pinned like the rest.
 */
const antigravity: Shaper = (value) => {
  const written = (["serverUrl", "url", "server_url"] as const).filter((key) => value[key] !== undefined && value[key] !== null);
  const addresses = [...new Set(written.map((key) => value[key]))];
  if (addresses.length > 1) {
    return { unsupported: `it sets ${written.map((key) => `\`${key}\``).join(" and ")} to different addresses, and Antigravity's documentation does not say which one it connects to` };
  }
  const address = addresses[0];
  if (value["command"] !== undefined && address !== undefined) {
    return { unsupported: "it sets both `command` and an address, and Antigravity reads one transport for each server" };
  }
  if (value["command"] !== undefined) return { entry: stdio(value, { cwd: true }) };
  if (address !== undefined) return { entry: remote("http", address, value["headers"]) };
  if (value["httpUrl"] !== undefined || value["sseUrl"] !== undefined) return { invalid: "Antigravity reads neither `httpUrl` nor `sseUrl`; a remote server's address is `serverUrl`" };
  return { invalid: "it has neither `command` nor `serverUrl`" };
};

/**
 * Windsurf: `~/.codeium/windsurf/mcp_config.json`, in the shape the clients before these share,
 * with one more name for the address: Cascade's page writes a remote server's as `serverUrl` or
 * `url` (docs.devin.ai/windsurf/plugins/cascade/mcp). `serverUrl` is read as `url` is, and two
 * different addresses are not guessed between. An entry without `serverUrl` (or with it `null`),
 * or that is not an object, passes through as it is, so it reads as it did before `serverUrl` was
 * read. The shared shape's `${VAR}` filling already fills the page's `${env:VAR}`, in the address
 * too.
 */
function windsurf(value: unknown): Shaped {
  if (!isRecord(value) || value["serverUrl"] === undefined || value["serverUrl"] === null) return { entry: value };
  const picked = addressOf(value, "Windsurf's");
  if ("unsupported" in picked) return picked;
  return { entry: { ...value, url: picked.address } };
}

const SHAPERS: Partial<Record<ClientKind, Shaper>> = {
  zed,
  codex,
  "gemini-cli": geminiCli,
  "roo-code": rooCode,
  kiro,
  "amazon-q": amazonQ,
  cline,
  devin,
  antigravity,
};

/** One entry of `client`'s server map, in the shared shape. */
export function shapeEntry(client: ClientKind, value: unknown): Shaped {
  if (client === "windsurf") return windsurf(value);
  const shaper = SHAPERS[client];
  if (shaper === undefined) return { entry: value };
  if (!isRecord(value)) return { invalid: "not an object" };
  return shaper(value);
}
