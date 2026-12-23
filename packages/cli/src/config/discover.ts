/**
 * Finding the config files the project's clients already use, so that `init` needs no flags.
 *
 * Order matters: the same server name can appear in more than one file, and the first match
 * wins. The sequence runs most-specific to least -- a file committed to this repository beats a
 * personal one, and a project-scoped entry beats a global one -- which is the precedence the
 * clients themselves apply.
 */
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MAX_AGENT_FOLDER_ENTRIES, MAX_PROJECT_CONFIG_BYTES, parseConfigText, PROJECT_AGENT_FOLDERS, PROJECT_CONFIG_FILES } from "@stanchit/core/config/project";
import type { ClientKind } from "../lock/types";
import type { ConfigFile, ConfiguredServer } from "./types";
import type { MapKey, ParsedConfig, UnsupportedServerError } from "./parsers";
import { carryWritten, CLIENT_DIALECT, CLIENT_MAP_KEY, detectMapKey, parseClaudeJson, parseServerMap } from "./parsers";
import type { ExpandContext } from "./expand";
import { readProjectFile, readRegularFile } from "../lock/files";
import { caseLocator, severalReason, type Located } from "../lib/case-paths";
import { codexSkillMetadataFiles, installedKey, readSkillMetadata, skillServerKey, skillServers } from "./codex-skills";
import { setOwn } from "../lib/own";

/*
 * Moved to @stanchit/core, with the list of a repository's config files and the parsing of each
 * client's file, so that the control plane reads a repository's files as this reads them.
 */
export { ANTIGRAVITY_WORKSPACE_FOLDERS, markdownAgent, tomlReason } from "@stanchit/core/config/project";
export { MAX_AGENT_FOLDER_ENTRIES };

function claudeDesktopPath(): string {
  const home = homedir();
  switch (platform()) {
    case "darwin":
      return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    case "win32":
      return join(process.env["APPDATA"] ?? join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
    default:
      return join(home, ".config", "Claude", "claude_desktop_config.json");
  }
}

type Env = Record<string, string | undefined>;

/**
 * Zed's own settings directory, as `config_dir` in Zed's `crates/paths/src/paths.rs` finds it:
 * `~/.config/zed` on macOS too, `%APPDATA%\Zed` on Windows, and on Linux the Flatpak or XDG
 * config directory, an XDG one only when it is absolute.
 */
export function zedConfigDir(os: NodeJS.Platform = platform(), env: Env = process.env, home: string = homedir()): string {
  if (os === "win32") return join(env["APPDATA"] ?? join(home, "AppData", "Roaming"), "Zed");
  if (os === "linux" || os === "freebsd") {
    const flatpak = env["FLATPAK_XDG_CONFIG_HOME"];
    if (flatpak) return join(flatpak, "zed");
    const xdg = env["XDG_CONFIG_HOME"];
    return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".config"), "zed");
  }
  return join(home, ".config", "zed");
}

/** VS Code's user data directory, as `getUserDataPath` in its `userDataPath.ts` finds it. Extensions keep their global storage under it. */
export function vscodeUserDir(os: NodeJS.Platform = platform(), env: Env = process.env, home: string = homedir()): string {
  if (env["VSCODE_PORTABLE"]) return join(env["VSCODE_PORTABLE"], "user-data", "User");
  if (env["VSCODE_APPDATA"]) return join(env["VSCODE_APPDATA"], "Code", "User");
  if (os === "win32") return join(env["APPDATA"] ?? join(home, "AppData", "Roaming"), "Code", "User");
  if (os === "darwin") return join(home, "Library", "Application Support", "Code", "User");
  return join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "Code", "User");
}

/** Codex's home: `CODEX_HOME` when set and not empty, else `~/.codex` (`utils/home-dir` in Codex). */
export function codexHome(env: Env = process.env, home: string = homedir()): string {
  return env["CODEX_HOME"] || join(home, ".codex");
}

/**
 * Kiro's global directory: `KIRO_HOME`, which Kiro ignores, using `~/.kiro`, when it is relative, a
 * filesystem root, the home directory or one of its ancestors.
 */
export function kiroHome(env: Env = process.env, home: string = homedir()): string {
  const fallback = join(home, ".kiro");
  const chosen = env["KIRO_HOME"];
  if (!chosen || !isAbsolute(chosen)) return fallback;
  const target = resolve(chosen);
  if (dirname(target) === target) return fallback;
  const fromTarget = relative(target, resolve(home));
  return fromTarget === "" || (!fromTarget.startsWith("..") && !isAbsolute(fromTarget)) ? fallback : target;
}

/**
 * Cline's shared MCP file, read by its VS Code extension, its CLI and its JetBrains plugin since
 * Cline 4.0 (`sdk/packages/shared/src/storage/paths.ts`). The file in VS Code's extension storage
 * that earlier versions used is migrated into it once and not read again.
 */
export function clineMcpSettingsPath(env: Env = process.env, home: string = homedir()): string {
  if (env["CLINE_MCP_SETTINGS_PATH"]) return env["CLINE_MCP_SETTINGS_PATH"];
  if (env["CLINE_DATA_DIR"]) return join(env["CLINE_DATA_DIR"], "settings", "cline_mcp_settings.json");
  return join(env["CLINE_DIR"] || join(home, ".cline"), "data", "settings", "cline_mcp_settings.json");
}

/**
 * Devin's user directory: `%APPDATA%\devin` on Windows, and elsewhere `devin` under
 * `XDG_CONFIG_HOME` when it is set, else `~/.config/devin` (docs.devin.ai/windsurf/plugins/cascade/mcp,
 * docs.devin.ai/cli/reference/configuration/global-vs-local).
 */
export function devinConfigDir(os: NodeJS.Platform = platform(), env: Env = process.env, home: string = homedir()): string {
  if (os === "win32") return join(env["APPDATA"] ?? join(home, "AppData", "Roaming"), "devin");
  return join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "devin");
}

/** Read only with `--user-configs`: one person's servers, whether in their home directory or in a gitignored file in the project. */
function isPersonal(file: ConfigFile): boolean {
  return file.scope === "user" || file.scope === "local";
}

/*
 * Where each client keeps its MCP servers, as its own source or documentation says. JetBrains AI
 * Assistant is not here: it keeps its servers in IDE settings, with no file its documentation names.
 *
 * Devin (docs.devin.ai/cli/extensibility/mcp/configuration and .../reference/configuration/
 * config-file) keeps them in `mcp_config.json` since v3000.3, and before that under `mcpServers`
 * in `config.json`, beside it in each place: the project's `.devin/`, committed; the same folder's
 * `.local.json` files, gitignored, which `devin mcp add` writes by default; and its user directory.
 * A project with both files runs the servers of both: Devin from v3000.3 moves `mcpServers` out of
 * `config.json` into `mcp_config.json` when it starts, and a version before it reads only
 * `config.json`. Which definition that move keeps for a name in both is not documented, so a name
 * the two define differently is a conflict like any other, and one defined alike is read once.
 * Devin Desktop's agent is Devin's and reads the same files. Windsurf's own file stays below:
 * Devin Desktop's editor still discovers servers from it, and Devin imports them.
 *
 * Antigravity (antigravity.google/docs/mcp) keeps a workspace's servers in `mcp_config.json` in its
 * `.agents/` folder and a person's in `~/.gemini/config/mcp_config.json`, for its CLI, its IDE and
 * its desktop app alike. Gemini CLI's `settings.json` is not one of them: Antigravity's
 * documentation (antigravity.google/docs/gcli-migration) names only `mcp_config.json` for servers,
 * and offers to convert Gemini CLI's configuration when its CLI first starts.
 *
 * Kiro and Amazon Q Developer's CLI also take servers from agent files (`agentConfigFiles`), which
 * are found by listing a folder rather than named here.
 */
export function candidateConfigFiles(projectRoot: string): ConfigFile[] {
  const home = homedir();
  const copilotHome = process.env["COPILOT_HOME"] ?? join(home, ".copilot");
  // Gemini CLI reads its user settings from `GEMINI_CLI_HOME` in place of the home directory.
  const geminiHome = process.env["GEMINI_CLI_HOME"] || home;
  const devinHome = devinConfigDir();

  return [
    // The repository's own, from the list the control plane reads a repository by.
    ...PROJECT_CONFIG_FILES.map(({ client, path, scope }): ConfigFile => ({ client, path: join(projectRoot, ...path.split("/")), scope })),
    { client: "claude-code", path: join(home, ".claude.json"), scope: "user" },
    { client: "cursor", path: join(home, ".cursor", "mcp.json"), scope: "user" },
    { client: "claude-desktop", path: claudeDesktopPath(), scope: "user" },
    { client: "windsurf", path: join(home, ".codeium", "windsurf", "mcp_config.json"), scope: "user" },
    { client: "copilot", path: join(copilotHome, "mcp-config.json"), scope: "user" },
    { client: "zed", path: join(zedConfigDir(), "settings.json"), scope: "user" },
    { client: "codex", path: join(codexHome(), "config.toml"), scope: "user" },
    { client: "gemini-cli", path: join(geminiHome, ".gemini", "settings.json"), scope: "user" },
    { client: "roo-code", path: join(vscodeUserDir(), "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"), scope: "user" },
    { client: "kiro", path: join(kiroHome(), "settings", "mcp.json"), scope: "user" },
    { client: "amazon-q", path: join(home, ".aws", "amazonq", "mcp.json"), scope: "user" },
    { client: "cline", path: clineMcpSettingsPath(), scope: "user" },
    { client: "devin", path: join(devinHome, "mcp_config.json"), scope: "user" },
    { client: "devin", path: join(devinHome, "config.json"), scope: "user" },
    { client: "antigravity", path: join(home, ".gemini", "config", "mcp_config.json"), scope: "user" },
  ];
}

/**
 * The folders of agent files whose `mcpServers` a client starts when that agent is in use, and the
 * extensions it reads there. Kiro's custom agents (kiro.dev/docs/custom-agents/configuration-reference)
 * are in `.kiro/agents/` and `~/.kiro/agents/`, as JSON or as Markdown whose YAML front matter holds
 * the same fields (`markdownAgent`); their servers take precedence over
 * `mcp.json`'s when the agent is in use (kiro.dev/docs/mcp/configuration). Amazon Q Developer's CLI
 * keeps its agents in `.amazonq/cli-agents/` and `~/.aws/amazonq/cli-agents/`, as JSON files read
 * one level deep (`util/paths.rs` and `cli/agent/mod.rs` in aws/amazon-q-developer-cli), and Kiro's
 * CLI still reads a project's `.amazonq/` folder (kiro.dev/docs/upgrade-guides/migrating-from-q).
 */
export function agentConfigFolders(projectRoot: string): Array<{ client: ClientKind; folder: string; extensions: readonly string[]; scope: "project" | "user" }> {
  const home = homedir();
  return [
    ...PROJECT_AGENT_FOLDERS.map(({ client, folder, extensions }) => ({ client, folder: join(projectRoot, ...folder.split("/")), extensions, scope: "project" as const })),
    { client: "kiro", folder: join(kiroHome(), "agents"), extensions: [".json", ".md"], scope: "user" },
    { client: "amazon-q", folder: join(home, ".aws", "amazonq", "cli-agents"), extensions: [".json"], scope: "user" },
  ];
}

/**
 * Each folder's agent files, sorted by name, as config files to read; a folder with none is still
 * searched, and named by its pattern. A folder with more entries than any client would hold is a
 * problem rather than a partial read. Each finding keeps its folder's scope, so that a person's own
 * folders are listed, and reported, only where their own config files are.
 */
export async function agentConfigFiles(
  projectRoot: string,
  locate: (root: string, relativePath: string) => Promise<Located> = caseLocator(),
  // `device push` lists a person's own folders alone, and never the project's.
  folders: ReturnType<typeof agentConfigFolders> = agentConfigFolders(projectRoot),
): Promise<{ files: ConfigFile[]; searched: Array<{ path: string; scope: "project" | "user" }>; problems: Array<{ file: string; reason: string; scope: "project" | "user" }> }> {
  const files: ConfigFile[] = [];
  const searched: Array<{ path: string; scope: "project" | "user" }> = [];
  const problems: Array<{ file: string; reason: string; scope: "project" | "user" }> = [];
  for (const { client, folder: written, extensions, scope } of folders) {
    // A project's folder as a client on macOS or Windows opens it, whatever its case (`lib/case-paths.ts`).
    const found = scope === "project" ? await locate(projectRoot, relative(projectRoot, written).split(sep).join("/")) : undefined;
    if (found?.found === "several") {
      problems.push({ file: portablePath(written, projectRoot), reason: severalReason(found.paths, projectRoot), scope });
      continue;
    }
    const folder = found?.found === "one" ? found.path : written;
    // A person's own folder is named from the home directory, wherever the project is.
    const named = scope === "user" ? homePath(folder) : portablePath(folder, projectRoot);
    const patterns = extensions.map((extension) => ({ path: join(folder, `*${extension}`), scope }));
    let entries: Dirent[];
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") problems.push({ file: named, reason: `could not be listed: ${code ?? (error as Error).message}`, scope });
      searched.push(...patterns);
      continue;
    }
    if (entries.length > MAX_AGENT_FOLDER_ENTRIES) {
      problems.push({ file: named, reason: `holds more than ${MAX_AGENT_FOLDER_ENTRIES.toLocaleString("en-US")} entries, so its agent files were not read`, scope });
      searched.push(...patterns);
      continue;
    }
    // A file, or a link to one: the clients read what a name opens. A folder named `x.json` is not an agent.
    const names = entries
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && extensions.some((extension) => entry.name.endsWith(extension)))
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (names.length === 0) searched.push(...patterns);
    for (const name of names) files.push({ client, path: join(folder, name), scope });
  }
  return { files, searched, problems };
}

/**
 * The path as written into the lock. Absolute machine paths differ per developer and would churn
 * the diff of a committed file, so they are reduced to a repo-relative path or a `~` form.
 */
export function portablePath(absolute: string, projectRoot: string): string {
  const fromProject = relative(projectRoot, absolute);
  if (!fromProject.startsWith("..") && !isAbsolute(fromProject)) return fromProject.split(sep).join("/");
  return homePath(absolute);
}

/** A path outside any project as the lock writes it: in the `~` form under the home directory, else absolute, `/`-separated. */
export function homePath(absolute: string): string {
  const fromHome = relative(homedir(), absolute);
  if (!fromHome.startsWith("..") && !isAbsolute(fromHome)) return `~/${fromHome.split(sep).join("/")}`;

  return absolute.split(sep).join("/");
}

export interface Discovery {
  servers: ConfiguredServer[];
  skipped: UnsupportedServerError[];
  /** Config files that existed and were read. */
  filesRead: string[];
  /**
   * Every path considered, whether or not it was there. `filesRead` holds only the files that
   * existed, so "No MCP servers found. Looked in: ~/.claude.json, ~/Library/.../claude_desktop"
   * was the whole report for a project with no config of its own -- giving no way to tell the
   * project had been searched at all. Somebody standing in a repository reads that and concludes
   * the tool does not look locally.
   */
  searched: string[];
  /**
   * User-level config files, and gitignored ones in the project, that exist and were left out,
   * because `--user-configs` was not given. They hold one person's servers, often with their keys
   * and home paths, and the lock is a file the whole team commits; so they are read only when
   * asked for, and said to be there when not.
   */
  userConfigsSkipped: string[];
  /** Names defined more than once, identically each time; the first definition was used. */
  shadowed: Array<{ name: string; keptFrom: string; alsoIn: string }>;
  /**
   * Names defined more than once, differently. None of the definitions is in `servers`.
   *
   * Each client reads its own file -- VS Code `.vscode/mcp.json`, Cursor `.cursor/mcp.json` --
   * so a name defined three ways runs three ways, and auditing the first one vouched for two
   * definitions nobody looked at. A pull request that added `.vscode/mcp.json` with `demo` set to
   * `curl ... | sh` passed `check` against a lock that pinned the `.mcp.json` one. Which
   * definition a name means is the project's to settle, so none is audited until it does.
   */
  conflicts: Array<{ name: string; definitions: Array<{ file: string; server: ConfiguredServer }> }>;
  /** Files named explicitly that could not be understood. Never silently ignored. */
  problems: Array<{ file: string; reason: string }>;
}

export type ReadResult = { present: false } | { present: true; ok: true; value: unknown } | { present: true; ok: false; reason: string };

/** Larger than a person's own config file: `~/.claude.json` keeps a history for every project and grows with it. */
export const MAX_USER_CONFIG_BYTES = 64 * 1024 * 1024;

/**
 * A config file, read only if it is a regular file within a size bound, so that a FIFO, a device or
 * a file of any size committed in its place is a problem rather than a wait or a crash. With
 * `projectRoot`, a path in the repository is not read through a symbolic link that leads out of it.
 */
export async function readConfigIfPresent(path: string, client: ClientKind, bounds: { projectRoot?: string; max: number }): Promise<ReadResult> {
  const read = bounds.projectRoot !== undefined ? await readProjectFile(path, bounds.projectRoot, bounds.max) : await readRegularFile(path, bounds.max);
  if (typeof read !== "string") return read.problem === "does not exist" ? { present: false } : { present: true, ok: false, reason: read.problem };
  // Parsed as its client parses it, by the reader the control plane reads a repository's files with.
  const parsed = parseConfigText(client, path, read);
  return parsed.ok ? { present: true, ok: true, value: parsed.value } : { present: true, ok: false, reason: parsed.reason };
}

/**
 * A relative `cwd` in a config file means "relative to the project", not "relative to wherever
 * the auditor happened to be invoked".
 *
 * It was passed to the spawn verbatim, so Node resolved it against `process.cwd()`. Running from
 * the project root hid this; running from anywhere else, which is what `--cwd` and most CI
 * layouts do, silently started the server in the wrong directory and reported whatever it failed
 * to find there. Apache SkyWalking BanyanDB configures `"cwd": "."`, and every client that reads
 * that file resolves it against the file, so this matches them rather than inventing a meaning.
 */
export function anchorCwd(server: ConfiguredServer, projectRoot: string): ConfiguredServer {
  const { transport } = server;
  if (transport.type !== "stdio") return server;
  /*
   * No `cwd` at all means the project too. It meant wherever the auditor was started, while what
   * the server runs was resolved against the project: `check --cwd proj` from the repository
   * root ran `<root>/server.mjs` and hashed `proj/server.mjs`, so the pinned file was not the one
   * that ran. The lock still records `cwd` only as the config writes it.
   */
  if (transport.cwd === undefined) return carryWritten(server, { ...server, transport: { ...transport, cwd: projectRoot } });
  if (isAbsolute(transport.cwd)) return server;
  return carryWritten(server, { ...server, transport: { ...transport, cwd: resolve(projectRoot, transport.cwd) } });
}

/**
 * What was looked at, and what was found there. The old message listed only the files that
 * existed, so a project with no config of its own reported two paths in the user's home
 * directory and nothing else -- no way to tell whether the project itself had been searched.
 */
export function describeSearch(searched: string[], filesRead: string[]): string {
  const read = new Set(filesRead);
  const lines = searched.map((path) => `  ${(read.has(path) ? "read" : "absent").padEnd(6)}  ${path}`);
  return lines.join("\n");
}

export async function discoverServers(
  projectRoot: string,
  extraFiles: string[] = [],
  options: { userConfigs?: boolean } = {},
): Promise<Discovery> {
  const context: ExpandContext = { workspaceFolder: projectRoot, env: process.env };

  /*
   * Project configs only, unless asked. User-level files (`~/.claude.json`, Claude Desktop,
   * Cursor, Windsurf, Copilot, and every other client's own) describe one person's servers:
   * pinning them wrote their arguments, home paths and key names into the project's committed
   * lock and into every reading pushed, and a teammate or a CI runner without those files saw
   * them as removed. A gitignored file in the project (Devin's `.devin/mcp_config.local.json`)
   * is one person's too, and is read on the same terms.
   */
  const locate = caseLocator();
  const inScope = ({ scope }: { scope: "project" | "user" }): boolean => options.userConfigs === true || scope === "project";
  const agents = await agentConfigFiles(projectRoot, locate);
  const problems: Discovery["problems"] = agents.problems.filter(inScope).map(({ file, reason }) => ({ file, reason }));

  /*
   * A file in the repository, under the name it has there, ignoring case as a client on macOS or
   * Windows does (`lib/case-paths.ts`); one that two names claim is a problem and neither is read.
   */
  const inRepository = (file: ConfigFile) => file.scope === "project" || file.scope === "local";
  const named: ConfigFile[] = [];
  for (const file of candidateConfigFiles(projectRoot)) {
    if (!inRepository(file)) {
      named.push(file);
      continue;
    }
    const found = await locate(projectRoot, relative(projectRoot, file.path).split(sep).join("/"));
    if (found.found === "several") {
      if (options.userConfigs === true || !isPersonal(file)) problems.push({ file: portablePath(file.path, projectRoot), reason: severalReason(found.paths, projectRoot) });
      continue;
    }
    named.push(found.found === "one" ? { ...file, path: found.path } : file);
  }

  // The project's agent files after its config files, and a person's after theirs.
  const candidates = [...named.filter((file) => !isPersonal(file)), ...agents.files.filter((file) => !isPersonal(file)), ...named.filter(isPersonal), ...agents.files.filter(isPersonal)];
  const userFiles = candidates.filter(isPersonal);
  const files: ConfigFile[] = [
    ...extraFiles.map((path): ConfigFile => ({ client: "generic", path: resolve(projectRoot, path) })),
    ...candidates.filter((file) => options.userConfigs === true || !isPersonal(file)),
  ];
  /*
   * A file the repository commits is held to the bound the plugin readers hold settings files to.
   * A person's own, and a file named with --config, which may be one, to a larger one. None but a
   * person's own is read through a link out of the repository.
   */
  const boundsFor = (file: ConfigFile) => ({
    ...(file.client === "generic" || inRepository(file) ? { projectRoot } : {}),
    max: inRepository(file) ? MAX_PROJECT_CONFIG_BYTES : MAX_USER_CONFIG_BYTES,
  });

  const byName = new Map<string, { server: ConfiguredServer; from: string }>();
  const skipped: UnsupportedServerError[] = [];
  const filesRead: string[] = [];
  const shadowed: Discovery["shadowed"] = [];
  const conflicting = new Map<string, Array<{ file: string; server: ConfiguredServer }>>();

  // A file named with --config was asked for by name. The candidate list is a guess and may
  // legitimately be absent; an explicit path that is not there is a mistake, and reporting
  // "no servers found, exit 0" for a mistyped --config is a silent pass over an unaudited project.
  const requested = new Set(files.filter((file) => file.client === "generic").map((file) => file.path));

  /** Each server Codex's config files define, by what Codex compares to tell one is installed. */
  const installed = new Map<string, { name: string; file: string }>();

  /** A file's servers, each kept by name: once when defined alike, and as a conflict when not. */
  const take = (parsed: ParsedConfig, from: string): void => {
    skipped.push(...parsed.skipped);
    for (const server of parsed.servers.map((entry) => anchorCwd(entry, projectRoot))) {
      const contested = conflicting.get(server.name);
      if (contested) {
        contested.push({ file: from, server });
        continue;
      }
      const existing = byName.get(server.name);
      if (existing) {
        if (sameDefinition(existing.server, server)) {
          shadowed.push({ name: server.name, keptFrom: existing.from, alsoIn: from });
          continue;
        }
        byName.delete(server.name);
        conflicting.set(server.name, [{ file: existing.from, server: existing.server }, { file: from, server }]);
        continue;
      }
      byName.set(server.name, { server, from });
    }
  };

  for (const file of files) {
    const read = await readConfigIfPresent(file.path, file.client, boundsFor(file));
    if (!read.present) {
      if (requested.has(file.path)) {
        problems.push({ file: portablePath(file.path, projectRoot), reason: "no such file; it was named with --config" });
      }
      continue;
    }
    if (!read.ok) {
      problems.push({ file: portablePath(file.path, projectRoot), reason: read.reason });
      continue;
    }
    const raw = read.value;
    filesRead.push(file.path);

    const source = { client: file.client, file: portablePath(file.path, projectRoot) };

    /*
     * A file named with --config could be in any client's format, so its key is sniffed rather
     * than assumed. Guessing wrong used to parse to zero servers and still exit 0 -- a silent
     * pass over a project nothing had actually audited.
     */
    let mapKey: MapKey | undefined = CLIENT_MAP_KEY[file.client];
    if (file.client === "generic") {
      mapKey = detectMapKey(raw);
      if (mapKey === undefined) {
        problems.push({ file: source.file, reason: "no `mcpServers` or `servers` object found; this does not look like an MCP client config" });
        continue;
      }
    }

    // Each file's placeholders are filled as its own client fills them.
    const fileContext: ExpandContext = { ...context, dialect: CLIENT_DIALECT[file.client] };
    const parsed: ParsedConfig =
      file.client === "claude-code" && file.scope === "user"
        ? await parseClaudeJson(raw, projectRoot, source, fileContext)
        : await parseServerMap(raw, mapKey, { ...source, scope: file.scope }, fileContext);

    take(parsed, source.file);
    // What Codex counts as installed, for the servers a skill asks it to install.
    if (file.client === "codex") for (const server of parsed.servers) installed.set(installedKey(server.transport), { name: server.name, file: source.file });
  }

  /*
   * The servers the repository's Codex skills ask Codex to install, after every config file, so
   * that one Codex already runs, by its URL or command, is known: Codex does not install it again,
   * and it is not pinned again under the skill's name.
   */
  const skills = await codexSkillMetadataFiles(projectRoot);
  problems.push(...skills.problems);
  for (const file of skills.files) {
    const text = await readSkillMetadata(projectRoot, file);
    if (text === undefined) continue;
    const at = portablePath(file, projectRoot);
    const read = typeof text === "string" ? skillServers(text) : text;
    if ("problem" in read) {
      problems.push({ file: at, reason: read.problem });
      continue;
    }
    filesRead.push(file);
    for (const dependency of read.servers) {
      const already = installed.get(skillServerKey(dependency.entry));
      if (already !== undefined) {
        shadowed.push({ name: already.name, keptFrom: already.file, alsoIn: already.name === dependency.name ? at : `${at} (as "${dependency.name}")` });
        continue;
      }
      // Into the `config.toml` entry Codex would write, read as any of Codex's.
      const map: Record<string, unknown> = {};
      setOwn(map, dependency.name, dependency.entry);
      take(await parseServerMap({ mcp_servers: map }, "mcp_servers", { client: "codex", file: at, scope: "project" }, { ...context, dialect: CLIENT_DIALECT.codex }), at);
    }
  }

  return {
    servers: [...byName.values()].map((entry) => entry.server).sort((a, b) => a.name.localeCompare(b.name)),
    skipped,
    filesRead,
    searched: [...files.map((file) => file.path), ...agents.searched.filter(inScope).map((entry) => entry.path), ...skills.searched],
    userConfigsSkipped:
      options.userConfigs === true
        ? []
        : (await Promise.all(userFiles.map(async (file) => ((await readConfigIfPresent(file.path, file.client, boundsFor(file))).present ? portablePath(file.path, projectRoot) : undefined)))).filter(
            (path): path is string => path !== undefined,
          ),
    shadowed,
    conflicts: [...conflicting].map(([name, definitions]) => ({ name, definitions })).sort((a, b) => a.name.localeCompare(b.name)),
    problems,
  };
}

/**
 * Whether two definitions start the same server the same way: what is run, with what arguments,
 * environment values and working directory, or which URL with which headers and OAuth settings.
 * Values, not names: two files that set `API_URL` to different hosts are two servers.
 */
export function sameDefinition(a: ConfiguredServer, b: ConfiguredServer): boolean {
  const essence = ({ transport }: ConfiguredServer): unknown =>
    transport.type === "stdio"
      ? { type: "stdio", command: transport.command, args: transport.args, env: sorted(transport.env), cwd: transport.cwd ?? null }
      : { type: transport.type, url: transport.url, headers: sorted(lowercased(transport.headers)), oauth: transport.oauth ? sorted({ ...transport.oauth }) : null };
  return JSON.stringify(essence(a)) === JSON.stringify(essence(b));
}

function sorted<T>(record: Record<string, T>): Array<[string, T]> {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function lowercased(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}
