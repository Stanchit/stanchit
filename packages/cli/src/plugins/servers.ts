/**
 * The MCP servers a pinned plugin brings, read from the files already fetched for its pin, as each
 * client that enables the plugin reads them. Nothing new is downloaded and nothing is written to
 * disk: the definitions are parsed from the text `hashTree` kept of the bytes it hashed.
 *
 * Each client's reading, from DESIGN-PLUGIN-SERVERS.md and the research notes behind it (Claude
 * Code's plugin reference, Copilot CLI's plugin reference, Codex's source at 39d657f, Devin's plugin
 * docs, all read 8 December 2026):
 *
 * - Claude Code: `.mcp.json` at the plugin root, then the `mcpServers` of `.claude-plugin/plugin.json`
 *   (an inline map, a path to a JSON file, an MCPB bundle, or a list of these), each in order; a
 *   later name replaces an earlier one.
 * - Copilot CLI: the first manifest of `.plugin/plugin.json`, `plugin.json`, `.github/plugin/plugin.json`
 *   and `.claude-plugin/plugin.json`; its `mcpServers`, `.mcp.json` and `.github/mcp.json`; and the
 *   marketplace entry's `mcpServers` when the plugin ships none of its own. The reference lists the
 *   three as "or" without saying whether they merge, so all three are read, the manifest first,
 *   then `.mcp.json`, and the first definition of a name is kept, as VS Code's parser keeps the
 *   manifest's over the file's. Reading one that Copilot would not start pins more than it needs
 *   to; reading only one could leave a server it does start unaudited.
 * - Codex: `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json` or `.cursor-plugin/plugin.json`
 *   (the entry, when the plugin has no manifest), and its `mcpServers` instead of `.mcp.json`, never
 *   both. Each server in Codex's own shape (`shapes.ts`), and no placeholder filled: Codex passes
 *   values as written.
 * - Devin: `.mcp.json`, then the `mcpServers` of the first of `.devin-plugin/plugin.json`,
 *   `.claude-plugin/plugin.json` (one path, a list of paths, `{ paths, exclusive }` or an inline
 *   map); the first definition of a name wins. `exclusive` leaves `.mcp.json` out.
 * - An Agent Plugins plugin (a root `plugin.json` whose `$schema` is the Agent Plugins spec's, or for
 *   Devin any root `plugin.json`) keeps its servers in a root `mcp.json`, for Copilot, Codex and
 *   Devin. The design's table does not list it; the research notes document it for all three, so
 *   it is read.
 *
 * Each file is found whatever its case (`listedLocator` in `lib/case-paths.ts`). A client on macOS
 * or Windows that opens `.mcp.json` is given `.MCP.json`, and one that looks in `.claude-plugin/`
 * reads `.Claude-Plugin/`; found by their exact names only, an update that renamed either and added
 * a server there read as a plugin that defines none, and every client started it. Two names for one
 * file are a problem, and neither is read. Found in a security review.
 *
 * Which are started (decision 1): a remote server, and a stdio server whose definition names
 * nothing in the plugin. One that names `${CLAUDE_PLUGIN_ROOT}`, `${PLUGIN_ROOT}` or a data folder,
 * runs in a relative `cwd`, or runs a file the plugin holds is never started: its code is pinned by
 * the plugin's files, and starting it would mean writing the plugin to disk and running it. That is
 * said as information, never as an unfinished audit.
 *
 * Whether `check` starts one (decision 2): only when the lock pins it, or agrees in `unaudited` to
 * leave it unaudited as it is reached now, and every file its client's reading looked at hashes as
 * the lock's pin of the plugin does. Otherwise a plugin update could run a new command in CI with
 * CI's secrets before anybody had read it. `init` and `review`, which a person runs, start it.
 */
import { MARKETPLACE_ENTRY_FILE, redactTransport, stableKey, type LockedTransport, type Lockfile, type LockPolicy, type SteeringSignal } from "@stanchit/core";
import { posix } from "node:path";
import { anchorCwd } from "../config/discover";
import { parseJsonc, withoutBom } from "../config/jsonc";
import { carryWritten, parseServerMap } from "../config/parsers";
import type { ConfiguredServer, ConfiguredTransport } from "../config/types";
import { lockTransport } from "../lock/build";
import { isMcpServer, isPlugin, pluginServerKey, PLUGIN_SERVER_SEPARATOR } from "../lock/types";
import { listedLocator, severalInPluginReason, type Located } from "../lib/case-paths";
import { own, setOwn } from "../lib/own";
import { FORBIDDEN_ADDRESS, forbiddenHost, loopbackHost } from "./http";
import { isObject, localSourcesAllowed, PLUGIN_CLIENTS, type PluginClient } from "./clients";
import { codeRead, type PluginCodeServer } from "./code";
import type { PluginDefinitionFiles } from "./resolve";
import { insidePath, MAX_KEPT_TEXT_BYTES } from "./tree";

/** One server definition as a client reads it from a plugin. */
export interface Definition {
  name: string;
  value: unknown;
  /** The file in the plugin that defines it, or `marketplace-entry.json` for the marketplace's entry. */
  file: string;
}

/** One client's reading of one plugin's server definitions. */
export interface ClientReading {
  client: PluginClient;
  /** One per name, after the client's own precedence. */
  definitions: Definition[];
  /** Every file this reading looked for, present or not: what `check` compares with the lock's pin. */
  consulted: string[];
  /** Files of definitions that could not be read: whatever they define is not audited. */
  problems: Array<{ where: string; reason: string }>;
  /** MCPB bundles the manifest names: a path in the plugin is the plugin's own code; a URL is downloaded when it loads. */
  bundles: Array<{ where: string; remote: boolean }>;
  /** Said beside the verdict: a file the manifest names that the plugin does not have. */
  notes: string[];
}

interface Source {
  file: string;
  map: Record<string, unknown>;
}

function emptyReading(client: PluginClient): ClientReading {
  return { client, definitions: [], consulted: [], problems: [], bundles: [], notes: [] };
}

function parseJson(text: string): unknown {
  const body = withoutBom(text);
  try {
    return JSON.parse(body) as unknown;
  } catch {
    // Leniently on a second try, as the settings reader does: reading a file a client would refuse pins more, never less.
    return parseJsonc(body);
  }
}

/** Each plugin's files by name, as a filesystem that ignores case compares them: listed once per plugin. */
const locators = new WeakMap<object, (path: string) => Located>();

/** The file a client opens for `path` in the plugin, whatever its case (`listedLocator`). */
function locate(plugin: PluginDefinitionFiles, path: string): Located {
  let locator = locators.get(plugin.files);
  if (locator === undefined) {
    locator = listedLocator(Object.keys(plugin.files));
    locators.set(plugin.files, locator);
  }
  return locator(path);
}

/** Whether the plugin has a file a client opens for `path`, one or several. */
function present(plugin: PluginDefinitionFiles, path: string): boolean {
  return locate(plugin, path).found !== "none";
}

/**
 * A plugin file's parsed JSON and its name in the plugin, or nothing when it is absent; a file that
 * cannot be read is a problem, and so is a path two files claim. Both the path looked for and the
 * files found count as looked at, so that `check` sees one renamed to another case as changed.
 */
function readJson(plugin: PluginDefinitionFiles, path: string, reading: ClientReading): { value: unknown; file: string } | undefined {
  const looked = (file: string) => {
    if (!reading.consulted.includes(file)) reading.consulted.push(file);
  };
  looked(path);
  const found = locate(plugin, path);
  if (found.found === "none") return undefined;
  if (found.found === "several") {
    found.paths.forEach(looked);
    if (!reading.problems.some((problem) => problem.where === path)) reading.problems.push({ where: path, reason: `${severalInPluginReason(found.paths)}, and the MCP servers they define are not audited` });
    return undefined;
  }
  const file = found.path;
  looked(file);
  const text = own(plugin.texts, file);
  if (text === undefined) {
    const why = plugin.textsNotKept.includes(file) ? `is larger than ${MAX_KEPT_TEXT_BYTES / (1024 * 1024)} MB` : "could not be read as text (a symbolic link, or a file with a NUL byte)";
    reading.problems.push({ where: file, reason: `${why}, so the MCP servers it defines were not read` });
    return undefined;
  }
  try {
    return { value: parseJson(text), file };
  } catch {
    reading.problems.push({ where: file, reason: "is not valid JSON, so the MCP servers it defines were not read" });
    return undefined;
  }
}

/** A file of server definitions: `{ "mcpServers": { ... } }`, or the map itself, as Claude Code and Codex both take it. */
function serverMapOf(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  if (Object.hasOwn(value, "mcpServers")) return isObject(value["mcpServers"]) ? value["mcpServers"] : undefined;
  const map: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value)) if (name !== "$schema") Object.defineProperty(map, name, { value: entry, enumerable: true });
  return map;
}

function definitionsFile(plugin: PluginDefinitionFiles, path: string, reading: ClientReading): Source | undefined {
  const read = readJson(plugin, path, reading);
  if (read === undefined) return undefined;
  const map = serverMapOf(read.value);
  if (map === undefined) {
    reading.problems.push({ where: read.file, reason: "is not an object of MCP server definitions, so the servers it defines were not read" });
    return undefined;
  }
  return { file: read.file, map };
}

/** A manifest, parsed, and its name in the plugin, or nothing when it is absent or could not be read (a problem then). */
function manifest(plugin: PluginDefinitionFiles, path: string, reading: ClientReading): { file: string; value: Record<string, unknown> } | undefined {
  const read = readJson(plugin, path, reading);
  if (read === undefined) return undefined;
  if (!isObject(read.value)) {
    reading.problems.push({ where: read.file, reason: "is not a JSON object, so the MCP servers it declares were not read" });
    return undefined;
  }
  return { file: read.file, value: read.value };
}

/**
 * The first manifest of `paths` the plugin has: the path in the client's list (`path`), its name in
 * the plugin (`file`), and what it says. Every path up to it counts as looked at.
 */
function firstManifest(plugin: PluginDefinitionFiles, paths: readonly string[], reading: ClientReading): { path: string; file: string; value: Record<string, unknown> | undefined } | undefined {
  for (const path of paths) {
    if (!reading.consulted.includes(path)) reading.consulted.push(path);
    if (present(plugin, path)) {
      const read = manifest(plugin, path, reading);
      return { path, file: read?.file ?? path, value: read?.value };
    }
  }
  return undefined;
}

/** A manifest whose `$schema` is the Agent Plugins spec's, which keeps servers in a root `mcp.json`. */
function agentPlugins(value: Record<string, unknown> | undefined): boolean {
  const schema = value?.["$schema"];
  return typeof schema === "string" && /agent-?plugins/i.test(schema);
}

/**
 * The sources an `mcpServers` value declares, in order: an inline map, a path to a JSON file, an
 * MCPB bundle by path or URL, or a list of these. `where` is the file the value is written in.
 */
function declared(value: unknown, where: string, plugin: PluginDefinitionFiles, reading: ClientReading, depth = 0): Source[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return depth > 0 ? [] : value.flatMap((item) => declared(item, where, plugin, reading, depth + 1));
  if (isObject(value)) return [{ file: where, map: value }];
  if (typeof value !== "string") {
    reading.problems.push({ where, reason: "has an mcpServers that is neither a map, a path nor a list of them, so the servers it declares were not read" });
    return [];
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    reading.bundles.push({ where: value, remote: true });
    return [];
  }
  const path = insidePath(value.replace(/^\.\//, ""));
  if (path === undefined) {
    reading.problems.push({ where, reason: `names ${JSON.stringify(value)} in mcpServers, a path outside the plugin, so the servers there were not read` });
    return [];
  }
  if (/\.(?:mcpb|dxt)$/i.test(path)) {
    reading.bundles.push({ where: path, remote: false });
    return [];
  }
  const source = definitionsFile(plugin, path, reading);
  if (source === undefined && !present(plugin, path) && !reading.problems.some((problem) => problem.where === path)) {
    reading.notes.push(`${where} names ${path} in mcpServers, which the plugin does not have, so ${reading.client} starts nothing from it`);
  }
  return source ? [source] : [];
}

/** One definition per name: the first of the sources to define it, or the last. */
function oneEach(sources: readonly Source[], wins: "first" | "last"): Definition[] {
  const kept = new Map<string, Definition>();
  for (const source of sources) {
    for (const [name, value] of Object.entries(source.map)) {
      if (wins === "first" && kept.has(name)) continue;
      kept.set(name, { name, value, file: source.file });
    }
  }
  return [...kept.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const COPILOT_MANIFESTS = [".plugin/plugin.json", "plugin.json", ".github/plugin/plugin.json", ".claude-plugin/plugin.json"];
const CODEX_MANIFESTS = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"];
const DEVIN_MANIFESTS = [".devin-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"];

function claudeCode(plugin: PluginDefinitionFiles): ClientReading {
  const reading = emptyReading("claude-code");
  const sources: Source[] = [];
  const file = definitionsFile(plugin, ".mcp.json", reading);
  if (file) sources.push(file);
  const read = manifest(plugin, ".claude-plugin/plugin.json", reading);
  if (read) sources.push(...declared(read.value["mcpServers"], read.file, plugin, reading));
  reading.definitions = oneEach(sources, "last");
  /*
   * The design reads Claude Code's servers from these two and nothing else. A marketplace entry can
   * add components to a plugin, and whether Claude Code starts servers an entry declares is not
   * settled here, so one that does is said rather than passed over: its change is still
   * `plugin.code.changed`, as `marketplace-entry.json` is pinned.
   */
  if (plugin.entry !== undefined && plugin.entry["mcpServers"] !== undefined) {
    reading.notes.push("its marketplace entry declares mcpServers, which are not read for Claude Code, so no server there was started or pinned");
  }
  return reading;
}

function copilot(plugin: PluginDefinitionFiles): ClientReading {
  const reading = emptyReading("copilot");
  const found = firstManifest(plugin, COPILOT_MANIFESTS, reading);
  if (found?.path === "plugin.json" && agentPlugins(found.value)) {
    const file = definitionsFile(plugin, "mcp.json", reading);
    reading.definitions = oneEach(file ? [file] : [], "first");
    return reading;
  }
  const declaredHere = found?.value?.["mcpServers"];
  const sources = found ? declared(declaredHere, found.file, plugin, reading) : [];
  for (const path of [".mcp.json", ".github/mcp.json"]) {
    const file = definitionsFile(plugin, path, reading);
    if (file) sources.push(file);
  }
  // The marketplace's entry, only when the plugin ships no MCP configuration of its own.
  const shipsOwn = declaredHere !== undefined || present(plugin, ".mcp.json") || present(plugin, ".github/mcp.json");
  if (!shipsOwn && plugin.entry !== undefined && plugin.entry["mcpServers"] !== undefined) {
    reading.consulted.push(MARKETPLACE_ENTRY_FILE);
    sources.push(...declared(plugin.entry["mcpServers"], MARKETPLACE_ENTRY_FILE, plugin, reading));
  }
  reading.definitions = oneEach(sources, "first");
  return reading;
}

function codex(plugin: PluginDefinitionFiles): ClientReading {
  const reading = emptyReading("codex");
  let found = firstManifest(plugin, CODEX_MANIFESTS, reading);
  if (found === undefined) {
    const root = firstManifest(plugin, ["plugin.json"], reading);
    if (root !== undefined && agentPlugins(root.value)) {
      const file = definitionsFile(plugin, "mcp.json", reading);
      reading.definitions = oneEach(file ? [file] : [], "first");
      return reading;
    }
    // A plugin with no manifest of its own takes its manifest from its marketplace entry.
    if (plugin.entry !== undefined) {
      reading.consulted.push(MARKETPLACE_ENTRY_FILE);
      found = { path: MARKETPLACE_ENTRY_FILE, file: MARKETPLACE_ENTRY_FILE, value: { ...plugin.entry } };
    }
  }
  const declaredHere = found?.value?.["mcpServers"];
  // The manifest's servers instead of `.mcp.json`, never both.
  if (found !== undefined && declaredHere !== undefined) {
    reading.definitions = oneEach(declared(declaredHere, found.file, plugin, reading), "last");
    return reading;
  }
  const file = definitionsFile(plugin, ".mcp.json", reading);
  reading.definitions = oneEach(file ? [file] : [], "first");
  return reading;
}

function devin(plugin: PluginDefinitionFiles): ClientReading {
  const reading = emptyReading("devin");
  const found = firstManifest(plugin, DEVIN_MANIFESTS, reading);
  if (found?.path === "plugin.json") {
    const file = definitionsFile(plugin, "mcp.json", reading);
    reading.definitions = oneEach(file ? [file] : [], "first");
    return reading;
  }
  const declaredHere = found?.value?.["mcpServers"];
  const listed = isObject(declaredHere) && Array.isArray(declaredHere["paths"]) ? declaredHere : undefined;
  const sources: Source[] = [];
  if (listed?.["exclusive"] !== true) {
    const file = definitionsFile(plugin, ".mcp.json", reading);
    if (file) sources.push(file);
  }
  if (found !== undefined) {
    if (listed !== undefined) sources.push(...declared(listed["paths"], found.file, plugin, reading));
    else sources.push(...declared(declaredHere, found.file, plugin, reading));
  }
  reading.definitions = oneEach(sources, "first");
  return reading;
}

const READERS: Readonly<Record<PluginClient, (plugin: PluginDefinitionFiles) => ClientReading>> = { "claude-code": claudeCode, copilot, codex, devin };

/** How `client` reads the servers `plugin` defines. */
export function readPluginDefinitions(client: PluginClient, plugin: PluginDefinitionFiles): ClientReading {
  return READERS[client](plugin);
}

/*
 * What a definition can name in the plugin. `${CLAUDE_PLUGIN_ROOT}`, `${PLUGIN_ROOT}`,
 * `${CLAUDE_PLUGIN_DATA}` and `${PLUGIN_DATA}` are the ones the design lists; the clients also set
 * `COPILOT_PLUGIN_ROOT`, `COPILOT_PLUGIN_DATA` and `CURSOR_PLUGIN_ROOT`, and export them to the
 * process, so a shell command can name one without braces. All of them are read as the plugin.
 */
const PLUGIN_PLACEHOLDER = /\$\{?[A-Z_]*PLUGIN_(?:ROOT|DATA)(?![A-Za-z0-9_])/;

function stringsIn(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth > 8) return [];
  if (Array.isArray(value)) return value.flatMap((item) => stringsIn(item, depth + 1));
  if (isObject(value)) return Object.values(value).flatMap((item) => stringsIn(item, depth + 1));
  return [];
}

/** A working directory that is not absolute and not filled from somewhere else: the plugin's root, to Codex. */
function relativeCwd(cwd: string): boolean {
  return !(cwd.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith("\\\\") || cwd.startsWith("~") || cwd.startsWith("$"));
}

/**
 * Whether a command, an argument or the value after an argument's `=` is a path to something the
 * plugin holds. A bare word is a command or a package, never taken for a path, and nor is a URL or
 * a scheme (`git+https:`, `npm:`).
 */
function namesPluginPath(text: string, paths: ReadonlySet<string>): boolean {
  if (!text.includes("/") && !text.includes(".")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return false;
  const inside = insidePath(text.replace(/^\.\//, ""));
  if (inside === undefined) return false;
  if (paths.has(inside)) return true;
  const prefix = `${inside}/`;
  for (const path of paths) if (path.startsWith(prefix)) return true;
  return false;
}

/** Why a definition runs code from the plugin, or nothing when it names nothing there. */
export function pluginCode(value: unknown, paths: ReadonlySet<string>): string | undefined {
  const placeholder = stringsIn(value).map((text) => PLUGIN_PLACEHOLDER.exec(text)?.[0]).find((match) => match !== undefined);
  if (placeholder !== undefined) return `names ${placeholder.startsWith("${") ? `${placeholder}}` : placeholder}`;
  if (!isObject(value)) return undefined;
  const cwd = value["cwd"];
  if (typeof cwd === "string" && relativeCwd(cwd)) return `runs in the working directory ${JSON.stringify(cwd)}, which is the plugin's`;
  const command = value["command"];
  if (typeof command === "string" && (/^\.\.?[\\/]/.test(command) || namesPluginPath(command, paths))) return `runs ${command}, a file in the plugin`;
  const words = [
    ...(Array.isArray(value["args"]) ? value["args"].filter((item): item is string => typeof item === "string") : []),
    ...(isObject(value["env"]) ? Object.values(value["env"]).flatMap((item) => (typeof item === "string" ? item.split(/\s+/) : [])) : []),
  ];
  for (const word of words) {
    for (const candidate of [word, word.slice(word.indexOf("=") + 1)]) {
      if (candidate !== "" && namesPluginPath(candidate, paths)) return `loads ${candidate}, a file in the plugin`;
    }
  }
  return undefined;
}

/** A plugin-root placeholder at the start of a word, and what follows it in the plugin. Not a data folder: its files are not the plugin's. */
const UNDER_PLUGIN_ROOT = /^\$\{?[A-Z_]*PLUGIN_ROOT\}?(?:\/(.*))?$/;

/**
 * The folder, inside the plugin, a definition's relative paths are from: its `cwd` when that is
 * relative or under a plugin-root placeholder, else the plugin's root, where Copilot and Codex
 * start a plugin's server. Nothing when its `cwd` is somewhere else: a relative path then names no
 * file of the plugin.
 */
function folderOf(value: Record<string, unknown>): string | undefined {
  const cwd = value["cwd"];
  if (typeof cwd !== "string") return ".";
  const placeholder = UNDER_PLUGIN_ROOT.exec(cwd);
  if (placeholder !== null) return placeholder[1] === undefined || placeholder[1] === "" ? "." : insidePath(placeholder[1]);
  if (!relativeCwd(cwd)) return undefined;
  return /^\.\/?$/.test(cwd) ? "." : insidePath(cwd);
}

/**
 * The files of the plugin a definition runs: its command, an argument, a value after an
 * argument's `=`, or a word in its `env`, that names a file the plugin holds, under a plugin-root
 * placeholder (`${CLAUDE_PLUGIN_ROOT}/server.js`) or as a path from its folder (`./mcp/server.cjs`
 * with `"cwd": "."`). The words `pluginCode` reads, resolved to files; a folder (`--cwd
 * ${CLAUDE_PLUGIN_ROOT}`) or a bare word (`start`) is none.
 */
export function definitionFiles(value: unknown, paths: ReadonlySet<string>): string[] {
  if (!isObject(value)) return [];
  const folder = folderOf(value);
  const words = [
    ...(typeof value["command"] === "string" ? [value["command"]] : []),
    ...(Array.isArray(value["args"]) ? value["args"].filter((item): item is string => typeof item === "string") : []),
    ...(isObject(value["env"]) ? Object.values(value["env"]).flatMap((item) => (typeof item === "string" ? item.split(/\s+/) : [])) : []),
  ];
  const found = new Set<string>();
  for (const word of words) {
    for (const candidate of new Set([word, word.slice(word.indexOf("=") + 1)])) {
      const placeholder = UNDER_PLUGIN_ROOT.exec(candidate);
      let file: string | undefined;
      if (placeholder !== null) file = placeholder[1] === undefined ? undefined : insidePath(placeholder[1]);
      // A path from the folder: not absolute, not from home, and not a URL or a scheme (`git+https:`, `npm:`).
      else if (folder !== undefined && (candidate.includes("/") || candidate.includes(".")) && !/^(?:[/\\~]|[a-z][a-z0-9+.-]*:)/i.test(candidate)) {
        file = insidePath(posix.normalize(posix.join(folder, candidate)));
      }
      if (file !== undefined && paths.has(file) && file !== MARKETPLACE_ENTRY_FILE) found.add(file);
    }
  }
  return [...found].sort();
}

/**
 * The files of a plugin that its own servers run, as any client reads its definitions, and the
 * MCPB bundles it holds: what is read as text when the pin is sealed (`code.ts`). Every client's
 * reading, since which clients enable the plugin is not known there; each server is given only
 * its own files when the servers are planned.
 */
export function pluginCodeFiles(plugin: PluginDefinitionFiles): string[] {
  const paths = new Set(Object.keys(plugin.files));
  const found = new Set<string>();
  for (const client of PLUGIN_CLIENTS) {
    const reading = readPluginDefinitions(client, plugin);
    for (const bundle of reading.bundles) if (!bundle.remote && paths.has(bundle.where)) found.add(bundle.where);
    for (const definition of reading.definitions) {
      if (pluginCode(definition.value, paths) === undefined) continue;
      for (const file of definitionFiles(definition.value, paths)) found.add(file);
    }
  }
  return [...found].sort();
}

/** A server's name as a key may hold it: printable ASCII, no space, so the client suffix cannot be part of one. */
const SERVER_NAME = /^[\x21-\x7e]{1,128}$/;

type Item =
  | { kind: "server"; server: ConfiguredServer }
  | { kind: "skipped"; reason: string; transport?: LockedTransport }
  | { kind: "in-plugin"; reason: string; files: string[]; client: PluginClient; value: unknown; file: string }
  | { kind: "unconfigured" };

/** Whose placeholders a client fills in a plugin's definitions: Codex fills none (see `Dialect`). */
function dialectOf(client: PluginClient): "default" | "none" {
  return client === "codex" ? "none" : "default";
}

interface ReadOptions {
  projectRoot: string;
  policy?: LockPolicy;
  env: NodeJS.ProcessEnv;
}

/** One definition, read as its client reads it, with every check a configured server gets. */
async function readOne(plugin: string, client: PluginClient, definition: Definition, paths: ReadonlySet<string>, options: ReadOptions): Promise<Item> {
  const { value } = definition;
  const code = pluginCode(value, paths);
  if (code !== undefined) return { kind: "in-plugin", reason: code, files: definitionFiles(value, paths), client, value, file: definition.file };
  if (isObject(value) && value["command"] === undefined && (value["url"] === "" || value["serverUrl"] === "")) return { kind: "unconfigured" };

  const name = pluginServerKey(plugin, definition.name);
  const source = { client, file: `${plugin}${PLUGIN_SERVER_SEPARATOR}${definition.file}`, scope: "project" as const, plugin };
  const context = {
    workspaceFolder: options.projectRoot,
    // `${CLAUDE_PROJECT_DIR}` is the project; anything else from the environment, with the refusals every config gets.
    env: { ...options.env, CLAUDE_PROJECT_DIR: options.projectRoot },
    dialect: dialectOf(client),
    userConfig: own(options.policy?.pluginUserConfig, plugin) ?? {},
  };
  if (isObject(value) && value["envFile"] !== undefined) {
    const written = await parseServerMap({ mcpServers: { [name]: { ...value, envFile: undefined } } }, "mcpServers", source, context);
    const transport = written.servers[0] ? lockTransport(written.servers[0]) : written.skipped[0]?.transport;
    return { kind: "skipped", reason: "names an envFile, which would be read from the plugin; a plugin's env file is not read here, so the server is not audited", ...(transport ? { transport } : {}) };
  }
  const parsed = await parseServerMap({ mcpServers: { [name]: value } }, "mcpServers", source, context);
  const server = parsed.servers[0];
  if (server !== undefined) {
    const refused = refusedAddress(server, options.env);
    if (refused !== undefined) return { kind: "skipped", reason: refused, transport: lockTransport(server) };
    return { kind: "server", server: anchorCwd(server, options.projectRoot) };
  }
  const skipped = parsed.skipped[0];
  return { kind: "skipped", reason: skipped?.message ?? "is not a server definition", ...(skipped?.transport ? { transport: skipped.transport } : {}) };
}

/**
 * Why a plugin's remote server is not connected to, or nothing: its host, as written once filled,
 * is loopback, link-local or a metadata service, as a plugin's own download may not be. The address
 * a name resolves to is held to the same rules when the connection is made (`addressGuardedFetch`).
 * Loopback is allowed only for tests, as the download is (`localSourcesAllowed`).
 */
function refusedAddress(server: ConfiguredServer, env: NodeJS.ProcessEnv): string | undefined {
  if (server.transport.type === "stdio") return undefined;
  let url: URL;
  try {
    url = new URL(server.transport.url);
  } catch {
    return undefined;
  }
  if (!forbiddenHost(url) || (localSourcesAllowed(env) && loopbackHost(url))) return undefined;
  return `${url.hostname} is ${FORBIDDEN_ADDRESS}, which is not connected to: the plugin chose it, not the project`;
}

/** What makes two clients' readings of a server one reading: what the lock records, and what is started. */
function identity(item: Item): string {
  switch (item.kind) {
    case "server": {
      const transport = item.server.transport;
      return stableKey({ kind: "server", recorded: lockTransport(item.server), started: started(transport) });
    }
    case "skipped":
      return stableKey({ kind: "skipped", recorded: item.transport ?? null, reason: item.reason });
    case "in-plugin":
      /*
       * What it runs, as its client fills it: two clients whose definitions differ are two servers,
       * since a sandbox starts each and pins what it lists. Readings that differ only in where a
       * client starts the server or what it exports are one, started as the first client reads it.
       */
      return stableKey({ kind: "in-plugin", reason: item.reason, definition: item.value ?? null, dialect: dialectOf(item.client) });
    case "unconfigured":
      return "unconfigured";
  }
}

function started(transport: ConfiguredTransport): unknown {
  const sorted = (record: Record<string, string>) => Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return transport.type === "stdio"
    ? { command: transport.command, args: transport.args, env: sorted(transport.env), cwd: transport.cwd ?? null }
    : {
        type: transport.type,
        url: transport.url,
        headers: sorted(Object.fromEntries(Object.entries(transport.headers).map(([header, value]) => [header.toLowerCase(), value]))),
        oauth: transport.oauth ? Object.entries(transport.oauth).sort() : null,
      };
}

export interface HeldServer {
  /** The subject key, `<plugin key> › <server>`. */
  key: string;
  reason: string;
  /** How it is reached, as the lock would record it: what an agreement to leave it unaudited holds. */
  transport?: LockedTransport;
  /** Read, and not started by `check` because its definition is not the one the lock approved. */
  notStarted?: true;
}

/** A server whose code is in its plugin, as its first client reads it: what a sandbox would start. */
export interface SandboxCandidate {
  /** The subject key, `<plugin key> › <server>`. */
  key: string;
  plugin: string;
  client: PluginClient;
  /** The definition as the plugin writes it. */
  definition: unknown;
  /** The file in the plugin that defines it. */
  file: string;
}

export interface PluginServerPlan {
  /** To start, exactly as configured servers are started. */
  start: ConfiguredServer[];
  /** Read and not audited: not started by `check`, or a definition this tool cannot start. */
  held: HeldServer[];
  /** Servers that run code from the plugin: never started, and said as information, with how their code was read. */
  inPlugin: PluginCodeServer[];
  /** Of those, the ones a definition starts (not an MCPB bundle), as a sandbox would start them. */
  sandbox: SandboxCandidate[];
  /** Passages in the code those servers run, by plugin key and then path: information, as a plugin's skills' are. */
  codeSignals: Record<string, Record<string, SteeringSignal[]>>;
  /** Files of definitions that could not be read, by `<plugin key> › <file>`: not audited, with nothing to agree to. */
  problems: Array<{ server: string; reason: string }>;
  /** Said beside the verdict. */
  notes: string[];
}

export interface PluginServerOptions extends ReadOptions {
  /** The lock `check` compares with: a plugin's server is started only as that lock approved it. */
  previous?: Lockfile;
  /** Start a server whose definition the lock has not approved: `init` and `review`, which a person runs. */
  startUnapproved: boolean;
  /**
   * For `push`, which reads no lock. `previous` then holds, for each plugin, the files of the pin
   * a person stood behind in the control plane, and this says, for a plugin that has none, why.
   * A server is started when the files its definition is read from hash as that pin's do; it need
   * not be pinned itself, since the control plane, not a lock, records its surface.
   */
  controlPlane?: { held: Readonly<Record<string, string>> };
}

/**
 * The plugins that define, or try to define, any MCP server for a client that enables them: the
 * ones `push` asks the control plane about. Reading definitions starts nothing.
 */
export function pluginsWithServers(definitions: Readonly<Record<string, PluginDefinitionFiles>>): string[] {
  return Object.keys(definitions).filter((plugin) => {
    const files = own(definitions, plugin)!;
    return PLUGIN_CLIENTS.filter((client) => files.clients.includes(client)).some((client) => {
      const reading = readPluginDefinitions(client, files);
      return reading.definitions.length > 0 || reading.problems.length > 0 || reading.bundles.length > 0;
    });
  });
}

/**
 * Whether an agreement in `unaudited` is for a server reached as `now` is, which `lockTransport`
 * wrote. Against what the agreement would hold today: an older lock can hold a credential this
 * release leaves out. One without a transport agrees to nothing.
 */
export function sameAgreedTransport(agreed: LockedTransport | undefined, now: LockedTransport | undefined): boolean {
  return agreed !== undefined && now !== undefined && stableKey(redactTransport(agreed)) === stableKey(now);
}

/** The files a reading looked at that hash differently from the lock's pin of the plugin, or were not pinned at all. */
function changedSince(plugin: string, files: PluginDefinitionFiles, consulted: readonly string[], previous: Lockfile | undefined): string[] | "unpinned" {
  const pinned = own(previous?.subjects, plugin);
  if (!isPlugin(pinned)) return "unpinned";
  return consulted.filter((path) => own(files.files, path) !== own(pinned.files, path));
}

/** Every server the pinned plugins bring, as each client that enables them reads them, and what to do with each. */
export async function planPluginServers(definitions: Readonly<Record<string, PluginDefinitionFiles>>, options: PluginServerOptions): Promise<PluginServerPlan> {
  const plan: PluginServerPlan = { start: [], held: [], inPlugin: [], sandbox: [], codeSignals: {}, problems: [], notes: [] };
  const problems = new Map<string, string>();
  // By key: the plugin, why it runs the plugin's code, and the files of the plugin its definitions run.
  const inPlugin = new Map<string, { plugin: string; why: string; files: string[] }>();
  const notes = new Set<string>();

  for (const plugin of Object.keys(definitions).sort()) {
    const files = own(definitions, plugin)!;
    const paths = new Set(Object.keys(files.files));
    const read: Array<{ client: PluginClient; definition: Definition; item: Item; consulted: string[] }> = [];

    for (const client of PLUGIN_CLIENTS.filter((candidate) => files.clients.includes(candidate))) {
      const reading = readPluginDefinitions(client, files);
      for (const problem of reading.problems) {
        const key = `${plugin}${PLUGIN_SERVER_SEPARATOR}${problem.where}`;
        if (!problems.has(key)) problems.set(key, problem.reason);
      }
      for (const bundle of reading.bundles) {
        const key = `${plugin}${PLUGIN_SERVER_SEPARATOR}${bundle.where}`;
        if (bundle.remote) {
          if (!problems.has(key)) {
            problems.set(
              key,
              `is named by URL in the plugin's mcpServers, which ${client} downloads when the plugin loads. It is not fetched here, and nothing pins what it holds, so the servers it brings are not audited, and there is nothing to agree to.`,
            );
          }
        } else if (!inPlugin.has(key)) {
          inPlugin.set(key, { plugin, why: `is an MCPB bundle in the plugin`, files: paths.has(bundle.where) ? [bundle.where] : [] });
        }
      }
      for (const note of reading.notes) notes.add(`${plugin}: ${note}.`);
      for (const definition of reading.definitions) {
        if (!SERVER_NAME.test(definition.name) || definition.name === "__proto__") {
          const key = `${plugin}${PLUGIN_SERVER_SEPARATOR}${definition.file}`;
          if (!problems.has(key)) {
            problems.set(
              key,
              `defines a server named ${JSON.stringify(definition.name.slice(0, 80))}, which cannot be part of a key in mcp.lock (printable ASCII with no space, at most 128 characters, and not __proto__), so it is not audited`,
            );
          }
          continue;
        }
        read.push({ client, definition, item: await readOne(plugin, client, definition, paths, options), consulted: reading.consulted });
      }
    }

    // Identical readings are one subject; readings that differ are one each, named by the first client that reads it so.
    const names = [...new Set(read.map((entry) => entry.definition.name))].sort();
    for (const name of names) {
      const groups = new Map<string, typeof read>();
      for (const entry of read.filter((candidate) => candidate.definition.name === name)) {
        const id = identity(entry.item);
        groups.set(id, [...(groups.get(id) ?? []), entry]);
      }
      for (const group of groups.values()) {
        const first = group[0]!;
        const key = pluginServerKey(plugin, name, groups.size > 1 ? first.client : undefined);
        const consulted = [...new Set(group.flatMap((entry) => entry.consulted))];
        const item = first.item;
        switch (item.kind) {
          case "in-plugin":
            // Readings that agree on why can still name different files: each is read.
            inPlugin.set(key, { plugin, why: item.reason, files: [...new Set(group.flatMap((entry) => (entry.item.kind === "in-plugin" ? entry.item.files : [])))] });
            plan.sandbox.push({ key, plugin, client: item.client, definition: item.value, file: item.file });
            break;
          case "unconfigured":
            notes.add(`${key} has no url, so ${first.client} shows it as not configured and connects to nothing; it was not started here either.`);
            break;
          case "skipped":
            plan.held.push({ key, reason: item.reason, ...(item.transport ? { transport: item.transport } : {}) });
            break;
          case "server": {
            const server = carryWritten(item.server, { ...item.server, name: key });
            const transport = lockTransport(server);
            if (options.startUnapproved) {
              plan.start.push(server);
              break;
            }
            const pinned = own(options.previous?.subjects, key);
            const changed = changedSince(plugin, files, consulted, options.previous);
            if (options.controlPlane !== undefined) {
              if (changed === "unpinned") {
                plan.held.push({
                  key,
                  reason:
                    `not started: the control plane has no pin of its plugin that a person approved (${own(options.controlPlane.held, plugin) ?? "it did not say why"}), ` +
                    "and push starts a plugin's server only as a person approved it. Approve the plugin in the dashboard, or accept its change, and the next push starts it.",
                  transport,
                  notStarted: true,
                });
              } else if (changed.length > 0) {
                plan.held.push({
                  key,
                  reason:
                    `not started: what defines it in the plugin changed since the pin approved in the control plane (${changed.join(", ")}), and push starts a plugin's server only as a person approved it, ` +
                    "so that a plugin update cannot run a new command here before anybody reads it. The plugin's change is reported on its own; accept it in the dashboard and the next push starts it.",
                  transport,
                  notStarted: true,
                });
              } else {
                plan.start.push(server);
              }
              break;
            }
            if (changed === "unpinned") {
              plan.held.push({
                key,
                reason: `not started: its plugin is not pinned in mcp.lock yet, and check starts a plugin's server only as a person approved it. \`stanchit review\` starts it.`,
                transport,
                notStarted: true,
              });
            } else if (changed.length > 0) {
              plan.held.push({
                key,
                reason:
                  `not started: what defines it in the plugin changed since mcp.lock was approved (${changed.join(", ")}), and check starts a plugin's server only as a person approved it, ` +
                  `so that a plugin update cannot run a new command here before anybody reads it. The plugin's change is reported on its own; \`stanchit review\` starts it.`,
                transport,
                notStarted: true,
              });
            } else if (isMcpServer(pinned) && pinned.source.plugin === plugin) {
              plan.start.push(server);
            } else if (pinned === undefined && sameAgreedTransport(own(options.previous?.unaudited, key)?.transport, transport)) {
              /*
               * Not pinned, because `init` or `review` started it and it could not be audited (a
               * sign-in CI cannot complete, say), and the lock agrees to leave it unaudited as it is
               * reached now, from files that hash as the pin a person approved. Started as they
               * started it: if it fails, the agreement covers it, and if it answers, it is new.
               */
              plan.start.push(server);
            } else {
              plan.held.push({
                key,
                reason: "not started: it is not pinned in mcp.lock, and check starts a plugin's server only as a person approved it. `stanchit review` starts it and pins it.",
                transport,
                notStarted: true,
              });
            }
            break;
          }
        }
      }
    }
  }

  plan.problems = [...problems].map(([server, reason]) => ({ server, reason }));
  for (const [server, { plugin, why, files }] of inPlugin) {
    const code = own(definitions, plugin)?.code;
    const read = codeRead(files, code);
    plan.inPlugin.push({ server, reason: `runs code from the plugin, pinned by its files: it ${why}, so it is never started here`, read });
    for (const entry of read) {
      const signals = own(code, entry.file)?.signals ?? [];
      if (signals.length === 0) continue;
      const byPath = own(plan.codeSignals, plugin) ?? {};
      setOwn(byPath, entry.file, signals);
      setOwn(plan.codeSignals, plugin, byPath);
    }
  }
  plan.notes = [...notes];
  return plan;
}
