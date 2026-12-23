/**
 * The MCP servers a repository's committed config files define, read from the files' text.
 *
 * The CLI finds these files on disk and reads them through this module; a control plane that scans
 * repositories through a code host's API, with no checkout and never starting a server, reads the
 * same files the same way: which paths are config files (`projectConfigFiles`), how each client
 * parses its own file (`parseConfigText`), and what each server it defines is reached by, as the
 * lock writes it (`configuredServers`). Nothing here reads the environment or the filesystem, and
 * nothing it returns holds a credential: environment and header values are left out, and the
 * command, arguments, working directory and URL are redacted as the lock redacts them.
 *
 * A person's own config files (`~/.claude.json` and the like), merging the same server from
 * several files, and the servers a Codex skill asks for are the CLI's.
 */
import { parse as parseToml } from "smol-toml";
import { parseDocument } from "yaml";
import { lockTransport } from "../lock/transport";
import type { ClientKind, LockedTransport } from "../lock/types";
import { folded, listedLocator, severalNamesReason } from "./case-paths";
import { CLIENT_MAP_KEY, declaredTransport, detectMapKey, type MapKey, readServerEntries } from "./entries";
import { jsonReason, parseJsonc, parseJsonWithComments, withoutBom } from "./jsonc";

/** Where a config file in the repository is: committed (`project`), or gitignored by its client's convention (`local`). */
export type ProjectScope = "project" | "local";

/** A config file in the repository: its client, its `/`-separated path from the repository's root, and its scope. */
export interface ProjectConfigFile {
  client: ClientKind;
  path: string;
  scope: ProjectScope;
}

/**
 * The folders Antigravity reads a workspace's customizations from, `.agents/` first, as its
 * documentation names them (antigravity.google/docs/customization-discovery): it "also recognizes
 * folders named `.agent/`, `_agents/`, and `_agent/`". Each may hold an `mcp_config.json`. Which one
 * wins when two do is not documented, so each is read, and a name two of them define differently
 * is a conflict like any other.
 */
export const ANTIGRAVITY_WORKSPACE_FOLDERS: readonly string[] = [".agents", ".agent", "_agents", "_agent"];

/**
 * The config files a repository may hold, in the order the CLI reads them: the same server name can
 * appear in more than one, and the first definition is the one kept when they agree. Devin's
 * `.local.json` files are one person's, gitignored, and read by the CLI only with `--user-configs`.
 * See the CLI's `candidateConfigFiles` for where each client's documentation names its file.
 */
export const PROJECT_CONFIG_FILES: readonly ProjectConfigFile[] = [
  { client: "claude-code", path: ".mcp.json", scope: "project" },
  { client: "vscode", path: ".vscode/mcp.json", scope: "project" },
  { client: "cursor", path: ".cursor/mcp.json", scope: "project" },
  { client: "zed", path: ".zed/settings.json", scope: "project" },
  { client: "codex", path: ".codex/config.toml", scope: "project" },
  { client: "gemini-cli", path: ".gemini/settings.json", scope: "project" },
  { client: "roo-code", path: ".roo/mcp.json", scope: "project" },
  { client: "kiro", path: ".kiro/settings/mcp.json", scope: "project" },
  { client: "amazon-q", path: ".amazonq/mcp.json", scope: "project" },
  { client: "devin", path: ".devin/mcp_config.json", scope: "project" },
  { client: "devin", path: ".devin/config.json", scope: "project" },
  { client: "devin", path: ".devin/mcp_config.local.json", scope: "local" },
  { client: "devin", path: ".devin/config.local.json", scope: "local" },
  ...ANTIGRAVITY_WORKSPACE_FOLDERS.map((folder): ProjectConfigFile => ({ client: "antigravity", path: `${folder}/mcp_config.json`, scope: "project" })),
];

/** A folder of agent files, each of which may define servers, and the extensions its client reads there. */
export interface AgentFolder {
  client: ClientKind;
  /** `/`-separated, from the repository's root. */
  folder: string;
  extensions: readonly string[];
}

/**
 * The repository's folders of agent files whose `mcpServers` a client starts when that agent is in
 * use, each read one level deep. Kiro's custom agents (kiro.dev/docs/custom-agents/configuration-reference)
 * are in `.kiro/agents/`, as JSON or as Markdown whose YAML front matter holds the same fields
 * (`markdownAgent`). Amazon Q Developer's CLI keeps its agents in `.amazonq/cli-agents/`, as JSON
 * (`util/paths.rs` and `cli/agent/mod.rs` in aws/amazon-q-developer-cli), and Kiro's CLI still reads
 * a project's `.amazonq/` folder (kiro.dev/docs/upgrade-guides/migrating-from-q).
 */
export const PROJECT_AGENT_FOLDERS: readonly AgentFolder[] = [
  { client: "kiro", folder: ".kiro/agents", extensions: [".json", ".md"] },
  { client: "amazon-q", folder: ".amazonq/cli-agents", extensions: [".json"] },
];

/** The most entries read from one agent folder; past it, the folder is reported, not guessed at. */
export const MAX_AGENT_FOLDER_ENTRIES = 1_000;

/** The largest config file the repository may commit and still have read: the CLI's bound for one. */
export const MAX_PROJECT_CONFIG_BYTES = 1024 * 1024;

/*
 * The config files whose own client reads them as JSON with comments and trailing commas. VS Code
 * reads `mcp.json` as `jsonc` with trailing commas allowed (its source says so); Cursor and Copilot
 * CLI accept both in their current releases, and Zed reads its settings with `serde_json_lenient`,
 * which allows both. Devin documents comments in its config files and says nothing of trailing
 * commas; both are taken, as the plugin reader takes them in `.devin/config.json`, so that the two
 * readers of that file never disagree about whether it can be read. Antigravity CLI reads both in
 * `mcp_config.json` since 1.1.24 (its CHANGELOG.md, google-antigravity/antigravity-cli; its IDE's
 * reading is not published). Gemini CLI strips comments
 * and then calls JSON.parse, so it takes a comment and refuses a trailing comma. Claude Code,
 * Claude Desktop, Roo Code, Cline and Amazon Q's IDE plugins parse with JSON.parse and refuse
 * both, and nothing published says what Windsurf or Kiro does, so for those a comment is
 * reported, as their client would fail on it. A file named with --config could be anyone's: it is
 * read leniently only when it is in VS Code's format.
 */
export const JSONC_CLIENTS: ReadonlySet<ClientKind> = new Set<ClientKind>(["vscode", "cursor", "copilot", "zed", "devin", "antigravity"]);
export const COMMENT_CLIENTS: ReadonlySet<ClientKind> = new Set<ClientKind>(["gemini-cli"]);
/** Codex's `config.toml`. */
export const TOML_CLIENTS: ReadonlySet<ClientKind> = new Set<ClientKind>(["codex"]);

/**
 * A TOML parser's complaint, without the lines of the file it quotes: a config file holds
 * credentials, and the reason is printed in CI logs.
 */
export function tomlReason(error: unknown): string {
  const { message, line, column } = error as { message?: string; line?: number; column?: number };
  const first = (message ?? String(error)).split("\n")[0]!.replace(/^Invalid TOML document: /, "");
  return line === undefined ? first : `${first} (line ${line}, column ${column ?? 0})`;
}

/** The front matter of a Markdown file: `---` on its first line, through the next line that is `---`. */
const FRONT_MATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * A Kiro agent written in Markdown: its front matter, read as YAML, holds what a JSON agent file
 * holds, `mcpServers` among it, and the body is the agent's prompt. A file with no front matter
 * names no server. The parser's complaint names a line and column, never the line's text.
 */
export function markdownAgent(body: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  const match = FRONT_MATTER.exec(body);
  if (!match) return { ok: true, value: {} };
  const doc = parseDocument(match[1] ?? "", { prettyErrors: false, uniqueKeys: true, merge: false });
  const error = doc.errors[0];
  if (error !== undefined) {
    // The YAML starts on the line after the opening `---`.
    const before = body.slice(0, match[0].indexOf("\n") + 1 + error.pos[0]);
    return { ok: false, reason: `its front matter is not valid YAML: ${error.message} (line ${before.split("\n").length}, column ${before.length - before.lastIndexOf("\n")})` };
  }
  return { ok: true, value: doc.toJS({ maxAliasCount: 100 }) as unknown };
}

/**
 * A config file's text, parsed as `client` parses its own file: what it holds, or why it could not
 * be read, by line and column and never quoting the file. `path` is the file's path or name, which
 * says whether a Kiro agent is Markdown.
 */
export function parseConfigText(client: ClientKind, path: string, text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  /*
   * A byte order mark is not JSON, and an editor on Windows may save one. It is taken off for every
   * client, those whose own reader would refuse it included (Gemini CLI, Roo Code, Cline): a server
   * pinned from a file its client cannot read yet is one already pinned when it can.
   */
  const body = withoutBom(text);
  if (client === "kiro" && path.endsWith(".md")) {
    try {
      return markdownAgent(body);
    } catch (error) {
      return { ok: false, reason: `its front matter could not be read: ${(error as Error).message}` };
    }
  }
  if (TOML_CLIENTS.has(client)) {
    try {
      return { ok: true, value: parseToml(body) as unknown };
    } catch (error) {
      return { ok: false, reason: `not valid TOML: ${tomlReason(error)}` };
    }
  }
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch (strict) {
    // By line and column, never quoting the file: `jsonReason`.
    let reason = jsonReason(strict, body);
    if (COMMENT_CLIENTS.has(client)) {
      try {
        return { ok: true, value: parseJsonWithComments(body) };
      } catch (lenient) {
        reason = jsonReason(lenient, body);
      }
    }
    if (JSONC_CLIENTS.has(client) || client === "generic") {
      try {
        const value = parseJsonc(body);
        if (client !== "generic" || detectMapKey(value) === "servers") return { ok: true, value };
      } catch (lenient) {
        if (client !== "generic") reason = jsonReason(lenient, body);
      }
    }
    /*
     * A config file that exists but will not parse is reported, not skipped. Skipping it means
     * a project whose only `.mcp.json` has a trailing comma audits as "no servers found" and
     * exits 0 -- a pass earned by failing to read the question.
     */
    return { ok: false, reason: `not valid JSON: ${reason}` };
  }
}

/** A server a config file defines, and what it is reached by, as `mcp.lock` writes it. */
export interface ProjectServer {
  name: string;
  source: { client: ClientKind; file: string; scope: ProjectScope };
  transport: LockedTransport;
}

/**
 * The servers a config file defines, and the entries it holds that name no server that can be
 * audited, with the reason; or why the file could not be read. See `configuredServers`.
 */
export type ProjectServers = { servers: ProjectServer[]; skipped: Array<{ name: string; reason: string }> } | { problem: string };

/** Whether `text` is more than `max` bytes as UTF-8, which is how the file it came from was stored. */
function exceedsBytes(text: string, max: number): boolean {
  // Each UTF-16 unit is at least one byte, and at most three.
  if (text.length > max) return true;
  if (text.length * 3 <= max) return false;
  return new TextEncoder().encode(text).length > max;
}

/**
 * The servers a config file in the repository defines, from its text: `client`'s file at `path`
 * (`/`-separated from the repository's root, as `projectConfigFiles` gives it), in `scope`.
 *
 * Each server is reached by its transport as written, nothing expanded and as the lock writes it
 * (`lockTransport`): environment variables and headers by name only, and a credential written
 * literally in the command, the arguments, the working directory or the URL left out. A
 * placeholder (`${API_KEY}`) stays as written, so a config that changes which variable it reads is
 * still a change. An entry with no transport that can be audited (a WebSocket server, a remote one
 * without a URL, one a Zed extension provides) is skipped with the reason the CLI gives. One the CLI
 * would not start for want of a variable, or because it runs a command for its headers, is still a
 * server here: what decides that is the environment the CLI runs in, not the file. VS Code's
 * `envFile` is not read, so the variables it adds, which the CLI pins by name, are not named here.
 */
export function configuredServers(client: ClientKind, path: string, text: string, scope: ProjectScope): ProjectServers {
  if (exceedsBytes(text, MAX_PROJECT_CONFIG_BYTES)) return { problem: `is larger than ${Math.round(MAX_PROJECT_CONFIG_BYTES / (1024 * 1024))} MB` };
  const parsed = parseConfigText(client, path, text);
  if (!parsed.ok) return { problem: parsed.reason };

  let mapKey: MapKey | undefined = CLIENT_MAP_KEY[client];
  if (client === "generic") {
    mapKey = detectMapKey(parsed.value);
    if (mapKey === undefined) return { problem: "no `mcpServers` or `servers` object found; this does not look like an MCP client config" };
  }

  const servers: ProjectServer[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  for (const read of readServerEntries(parsed.value, mapKey, client)) {
    if (!("entry" in read)) {
      skipped.push({ name: read.name, reason: "unsupported" in read ? read.unsupported : read.invalid });
      continue;
    }
    const declared = declaredTransport(read.entry);
    if ("unsupported" in declared) {
      skipped.push({ name: read.name, reason: declared.unsupported });
      continue;
    }
    const source = { client, file: path, scope };
    servers.push({ name: read.name, source, transport: lockTransport({ name: read.name, source: { ...source }, transport: declared.transport }) });
  }
  return { servers, skipped };
}

/** A path that cannot be read as a config file, said as the end of a sentence about it. */
export interface ProjectConfigProblem {
  /** The path as the client names it, or the one listed. */
  file: string;
  reason: string;
  scope: ProjectScope;
}

/**
 * The config files among a repository's files, in the order the CLI reads them: the committed
 * config files, then the agent files, then the gitignored ones (`scope: "local"`), which the CLI
 * reads only with `--user-configs`.
 *
 * `paths` are the repository's files, each `/`-separated from its root, as `git ls-files` or a code
 * host's tree lists them; a folder may be listed too, and a path that has others below it is read
 * as one. Each is matched ignoring case, as a client on macOS or Windows opens it, and found under
 * its name as listed; one that two listed names differing only in case both claim is a problem, and
 * neither is read. An agent folder is read one level deep, as its client reads it, and one with more
 * than `MAX_AGENT_FOLDER_ENTRIES` entries is a problem rather than a partial read.
 */
export function projectConfigFiles(paths: Iterable<string>): { files: ProjectConfigFile[]; problems: ProjectConfigProblem[] } {
  const listed = [...paths];
  const locate = listedLocator(listed);
  // Every folder a listed path is in, folded: a listed path that is one is not a file.
  const folders = new Set<string>();
  for (const path of listed) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end += 1) folders.add(folded(parts.slice(0, end).join("/")));
  }

  // The agent folders' problems first, then the config files', in the order the CLI reports them.
  const problems: ProjectConfigProblem[] = [];
  const configProblems: ProjectConfigProblem[] = [];
  const configFiles: ProjectConfigFile[] = [];
  for (const file of PROJECT_CONFIG_FILES) {
    const found = locate(file.path);
    if (found.found === "none") continue;
    if (found.found === "several") {
      configProblems.push({ file: file.path, reason: severalNamesReason(found.paths), scope: file.scope });
      continue;
    }
    if (folders.has(folded(found.path))) {
      configProblems.push({ file: found.path, reason: "is a directory", scope: file.scope });
      continue;
    }
    configFiles.push({ ...file, path: found.path });
  }

  const agentFiles: ProjectConfigFile[] = [];
  for (const { client, folder, extensions } of PROJECT_AGENT_FOLDERS) {
    const wanted = folder.split("/").map(folded);
    // Each spelling of the folder listed, and the names directly in it: every entry, and the files.
    const spellings = new Map<string, { entries: Set<string>; files: Set<string> }>();
    for (const path of listed) {
      const parts = path.split("/");
      if (parts.length <= wanted.length || !wanted.every((part, index) => folded(parts[index]!) === part)) continue;
      const spelled = parts.slice(0, wanted.length).join("/");
      let found = spellings.get(spelled);
      if (found === undefined) spellings.set(spelled, (found = { entries: new Set(), files: new Set() }));
      const name = parts[wanted.length]!;
      found.entries.add(name);
      // A file directly in the folder; a deeper one is in a folder of its own, which no client reads.
      if (parts.length === wanted.length + 1) found.files.add(name);
    }
    if (spellings.size === 0) continue;
    if (spellings.size > 1) {
      problems.push({ file: folder, reason: severalNamesReason([...spellings.keys()].sort()), scope: "project" });
      continue;
    }
    const [spelled, { entries, files }] = [...spellings][0]!;
    if (entries.size > MAX_AGENT_FOLDER_ENTRIES) {
      problems.push({ file: spelled, reason: `holds more than ${MAX_AGENT_FOLDER_ENTRIES.toLocaleString("en-US")} entries, so its agent files were not read`, scope: "project" });
      continue;
    }
    // A file, by the extensions its client reads: a folder named `x.json` is not an agent.
    const names = [...files]
      .filter((name) => extensions.some((extension) => name.endsWith(extension)) && !folders.has(folded(`${spelled}/${name}`)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) agentFiles.push({ client, path: `${spelled}/${name}`, scope: "project" });
  }

  return {
    files: [...configFiles.filter((file) => file.scope === "project"), ...agentFiles, ...configFiles.filter((file) => file.scope === "local")],
    problems: [...problems, ...configProblems],
  };
}
