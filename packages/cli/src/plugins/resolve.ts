/**
 * From an enabled plugin to a pin: find its marketplace, read the marketplace's entry for it, fetch
 * what the entry points at, and hash every file.
 *
 * Nothing from a plugin runs. A `command` source, which a client runs on every machine to produce
 * the plugin, is never run here: there is nothing fixed to pin, so the plugin is reported as one
 * that cannot be pinned, and like an unreachable server it leaves the audit incomplete unless the
 * project acknowledges it. So does a marketplace or a directory on somebody's machine rather than in
 * the repository.
 */
import { lstat, readlink, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { digest, reseal, sanitizeUrl, toJson, type SteeringSignal } from "@stanchit/core";
import { MAX_ARTIFACT_BYTES, readRegularFile, readRegularFileSync } from "../lock/files";
import { locateIgnoringCase, severalReason } from "../lib/case-paths";
import type { JsonObject, LockedMarketplaceSource, LockedPlugin, LockedPluginMarketplace, LockedPluginOrigin, LockedPluginSource, LockedPluginWhence } from "../lock/types";
import { MARKETPLACE_ENTRY_FILE, redactCommand, redactCwd } from "@stanchit/core";
import { own } from "../lib/own";
import { zipEntries } from "./archives";
import { fetchCommit, listTree, loadFiles, MAX_MARKETPLACE_BYTES, readPath, scratchRepository, type GitOptions, type ListedEntry, type Scratch } from "./git";
import { download, forbiddenHost } from "./http";
import { npmPlugin } from "./npm";
import type { DeclaredMarketplace, EnabledPlugin, PluginDiscovery } from "./settings";
import { hashTree, insidePath, MAX_PLUGIN_BYTES, MAX_PLUGIN_FILES, under, type TreeEntry } from "./tree";
import type { LockClient } from "../lock/types";
import { createHash } from "node:crypto";
import { isObject, PLUGIN_CLIENTS, type PluginClient } from "./clients";
import { readPluginCode, type CodeFile } from "./code";
import { pluginCodeFiles } from "./servers";

// Defined in `clients.ts`, so that reading server definitions needs nothing from this module; exported here as they always were.
export { isObject, localSourcesAllowed, PLUGIN_CLIENTS, type PluginClient } from "./clients";

/** Claude Code's clone timeout. */
export const PLUGIN_FETCH_TIMEOUT_MS = 120_000;

/**
 * Marketplaces a client knows without being told, each confirmed from the client's own docs:
 * - `claude-plugins-official`: "claude plugin marketplace add anthropics/claude-plugins-official"
 *   (code.claude.com/docs/en/plugins/install).
 * - `awesome-copilot`: "The built-in marketplace ... is awesome-copilot", linking github/awesome-copilot
 *   (docs.github.com/en/copilot/concepts/agents/copilot-cli/about-cli-plugins).
 * Any other marketplace a project does not declare cannot be resolved, and is reported as such.
 */
export const BUILT_IN_MARKETPLACES: Readonly<Record<string, { client: LockClient; repo: string }>> = {
  "claude-plugins-official": { client: "claude-code", repo: "anthropics/claude-plugins-official" },
  "awesome-copilot": { client: "copilot", repo: "github/awesome-copilot" },
};

/** Where each client looks for `marketplace.json` in a repository whose source names no `path`. */
const MARKETPLACE_FILES: Record<string, readonly string[]> = {
  "claude-code": [".claude-plugin/marketplace.json"],
  // Copilot CLI's plugin reference, in the order it checks them.
  copilot: ["marketplace.json", ".plugin/marketplace.json", ".github/plugin/marketplace.json", ".claude-plugin/marketplace.json"],
};

/** Where each client looks for a plugin's own manifest, for its `version`. */
export const MANIFEST_FILES = [".claude-plugin/plugin.json", "plugin.json", ".plugin/plugin.json", ".github/plugin/plugin.json"];

/**
 * What the MCP servers a pinned plugin brings are read from: the plugin's files as this run hashed
 * them, the text kept of its JSON files, its marketplace entry, and the clients that enable it.
 * Nothing new is fetched for them, and nothing is written to disk.
 */
export interface PluginDefinitionFiles {
  clients: PluginClient[];
  /** Every file the pin holds, by path, with its hash: what `check` compares with the lock's pin. */
  files: Readonly<Record<string, string>>;
  texts: Readonly<Record<string, string>>;
  /** JSON files whose text was not kept, being too large; see `hashTree`. */
  textsNotKept: readonly string[];
  /** The marketplace's entry for the plugin, where it has one. */
  entry?: Readonly<Record<string, unknown>>;
  /** The files its servers run, read as text when the pin was sealed, by path (`code.ts`). */
  code?: Readonly<Record<string, CodeFile>>;
  /**
   * The plugin as it was fetched, for a plugin whose own servers run its code: what a sandbox writes
   * them from, each file read again and held to `files` (`sandbox.ts`). Absent for any other plugin.
   */
  entries?: readonly TreeEntry[];
}

export interface PluginFailure {
  key: string;
  reason: string;
  /** How the plugin is sourced, where that could be read: what an acknowledgement in `unaudited` records. */
  whence?: LockedPluginWhence;
}

/**
 * What one reader of plugins found: the Claude Code and Copilot settings, Devin's config, or Codex's.
 * The readers differ in which files they read and how a file names a plugin; from the source on,
 * every plugin goes through the same fetch, hashing and steering scan below.
 */
export interface ReaderResult {
  subjects: Record<string, LockedPlugin>;
  failures: PluginFailure[];
  /** Steering signals in files that reach the model, by plugin key and then by path. */
  signals: Record<string, Record<string, SteeringSignal[]>>;
  /** What each pin does not cover, by plugin key. Reported, never failed. */
  gaps: Record<string, string[]>;
  /** Files that exist and could not be read, or name a plugin in a way no client reads. Never skipped: an unfinished audit. */
  problems: Array<{ file: string; reason: string }>;
  /** Files that existed and were read. */
  filesRead: string[];
  /** Said beside the verdict and never part of it: something named that the client does not install, so nothing was pinned. */
  notes: string[];
  /** For each pinned plugin, what its MCP servers are read from. */
  definitions: Record<string, PluginDefinitionFiles>;
}

export function emptyReaderResult(): ReaderResult {
  return { subjects: {}, failures: [], signals: {}, gaps: {}, problems: [], filesRead: [], notes: [], definitions: {} };
}

/** What every fetch in one run shares. */
export interface FetchOptions {
  projectRoot: string;
  timeoutMs: number;
  localSources: boolean;
  env: NodeJS.ProcessEnv;
}

/** A plugin that cannot be pinned, or could not be this time, with the reason as the end of a sentence about it. */
export class Unpinned extends Error {
  constructor(
    reason: string,
    readonly whence?: LockedPluginWhence,
  ) {
    super(reason);
  }
}

export const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
export const FULL_SHA = /^[0-9a-f]{40}$/;
export const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * A git URL as the lock records it: no password, query or fragment, and no username on HTTPS, where
 * it is a credential. `git@host:path` and `ssh://git@host/...` keep `git@`, which is not one.
 */
export function recordedGitUrl(url: string): string {
  if (/^[\w.-]+@[\w.-]+:/.test(url) && !url.includes("://")) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "ssh:") {
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    }
  } catch {
    return url;
  }
  return sanitizeUrl(url);
}

/**
 * What a git URL is, for deciding whether it can be fetched and pinned.
 *
 * The host is held to the same rule as a download (`forbiddenHost`), because the URL comes from a
 * pull request and `check` fetches it from CI. A list of its own here let `127.0.0.2`, `0.0.0.0`,
 * `[::ffff:127.0.0.1]` and the cloud metadata addresses through to git while `download` refused
 * them. Git resolves names itself, so a name that resolves to one of them is not caught here; the
 * literal forms are.
 */
export function gitRemote(url: string, local: boolean): { ok: true } | { ok: false; reason: string } {
  if (url.startsWith("-")) return { ok: false, reason: `names the git URL ${JSON.stringify(url)}, which reads as an option` };
  const scp = /^[\w.-]+@([\w.-]+):/.exec(url);
  if (scp && !url.includes("://")) {
    const host = scp[1] ?? "";
    return forbiddenHost(new URL(`ssh://${host}`)) ? { ok: false, reason: `comes from ${host}, a loopback, link-local or metadata address, which is not fetched` } : { ok: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `comes from ${url}, a path on one machine rather than a repository anyone can fetch, so it cannot be pinned` };
  }
  if (parsed.protocol === "file:") {
    return local ? { ok: true } : { ok: false, reason: `comes from ${url}, a path on one machine rather than a repository anyone can fetch, so it cannot be pinned` };
  }
  if (!["https:", "http:", "ssh:"].includes(parsed.protocol)) return { ok: false, reason: `comes from ${parsed.protocol} URL, which is not fetched` };
  if (forbiddenHost(parsed)) {
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return { ok: false, reason: `comes from ${host}, a loopback, link-local or metadata address, which is not fetched` };
  }
  return { ok: true };
}

/**
 * The `Authorization` header for a fetch from github.com or gitlab.com, from a token in the
 * environment, or nothing. A token is only ever sent to the host it is for, and the lock never
 * holds it: which variable is read is decided by the host, so nothing about it is written down.
 */
function authorizationFor(url: string, env: NodeJS.ProcessEnv): GitOptions["authorization"] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  const basic = (user: string, token: string) => `basic ${Buffer.from(`${user}:${token}`, "utf8").toString("base64")}`;
  if (parsed.hostname === "github.com") {
    const token = env["GITHUB_TOKEN"] || env["GH_TOKEN"];
    return token ? { origin: "https://github.com", header: basic("x-access-token", token) } : undefined;
  }
  if (parsed.hostname === "gitlab.com") {
    const token = env["GITLAB_TOKEN"];
    return token ? { origin: "https://gitlab.com", header: basic("oauth2", token) } : undefined;
  }
  return undefined;
}

/** The marketplace root for a marketplace file at `path` in a repository: the folder that holds `.claude-plugin/`. */
function rootOf(path: string): string {
  const dir = posix.dirname(path);
  if (dir.endsWith(".github/plugin")) return posix.dirname(posix.dirname(dir)).replace(/^\.$/, "");
  if (dir.endsWith(".claude-plugin") || dir.endsWith(".plugin")) return posix.dirname(dir).replace(/^\.$/, "");
  return dir === "." ? "" : dir;
}

/** A catalogue read and the files it can resolve relative paths in. */
export interface Marketplace {
  recorded: LockedMarketplaceSource;
  commit?: string;
  catalogue: Record<string, unknown>;
  /** Where relative plugin sources resolve: a git tree, a directory in the repository, or nowhere. */
  files: { kind: "git"; url: string; repo: string; commit: string; root: string; entries?: ListedEntry[] } | { kind: "directory"; root: string } | { kind: "none"; why: string };
}

/** One run's fetches, so a marketplace or a repository named by several plugins is fetched once. */
export class Fetches {
  private readonly scratch: Scratch[] = [];
  private readonly marketplaces = new Map<string, Promise<Marketplace>>();
  private readonly commits = new Map<string, Promise<{ repo: string; commit: string }>>();
  private realRoot: string | undefined;

  constructor(private readonly options: FetchOptions) {}

  private git(url: string): GitOptions {
    return { timeoutMs: this.options.timeoutMs, allowFile: this.options.localSources, authorization: authorizationFor(url, this.options.env) };
  }

  async dispose(): Promise<void> {
    await Promise.all(this.scratch.map((scratch) => scratch.dispose().catch(() => {})));
  }

  /** One commit of a repository, fetched into a scratch repository of its own. */
  commit(url: string, want: { sha?: string; ref?: string }): Promise<{ repo: string; commit: string }> {
    const key = `${url}\0${want.sha ?? ""}\0${want.ref ?? ""}`;
    let pending = this.commits.get(key);
    if (pending === undefined) {
      pending = (async () => {
        const scratch = await scratchRepository(this.git(url));
        this.scratch.push(scratch);
        const commit = await fetchCommit(scratch.dir, url, want, this.git(url));
        return { repo: scratch.dir, commit };
      })();
      this.commits.set(key, pending);
    }
    return pending;
  }

  async entries(url: string, repo: string, commit: string): Promise<ListedEntry[]> {
    return listTree(repo, commit, this.git(url));
  }

  async load(url: string, repo: string, entries: ListedEntry[]): Promise<TreeEntry[]> {
    return loadFiles(repo, entries, { ...this.git(url), maxFiles: MAX_PLUGIN_FILES, maxBytes: MAX_PLUGIN_BYTES });
  }

  /** One file of a fetched commit, such as a marketplace file, or nothing when the commit has no such file. */
  async file(url: string, repo: string, commit: string, path: string): Promise<Buffer | undefined> {
    return readPath(repo, commit, path, this.git(url));
  }

  /** The repository's real path, for telling a directory in it from one outside it. */
  async root(): Promise<string> {
    this.realRoot ??= await realpath(this.options.projectRoot).catch(() => resolve(this.options.projectRoot));
    return this.realRoot;
  }

  marketplace(name: string, declared: DeclaredMarketplace | undefined): Promise<Marketplace> {
    let pending = this.marketplaces.get(name);
    if (pending === undefined) {
      pending = this.readMarketplace(name, declared);
      this.marketplaces.set(name, pending);
    }
    return pending;
  }

  private async readMarketplace(name: string, declared: DeclaredMarketplace | undefined): Promise<Marketplace> {
    const builtIn = own(BUILT_IN_MARKETPLACES, name);
    const source = declared !== undefined ? declared.source : builtIn ? { source: "github", repo: builtIn.repo } : undefined;
    const client = declared?.client ?? builtIn?.client ?? "claude-code";
    if (source === undefined) {
      throw new Unpinned(
        `comes from the marketplace ${JSON.stringify(name)}, which no settings file this tool reads declares in extraKnownMarketplaces and which no client knows without being told; declare it in the project's settings`,
      );
    }
    if (!isObject(source) || typeof source["source"] !== "string") {
      throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose source in ${declared?.file ?? "the settings"} is not an object with a "source" type`);
    }
    const type = source["source"];
    const ref = str(source["ref"]);
    const path = str(source["path"]);
    const sparsePaths = Array.isArray(source["sparsePaths"]) ? source["sparsePaths"].filter((entry): entry is string => typeof entry === "string") : undefined;
    const repoFields = { ...(ref ? { ref } : {}), ...(path ? { path } : {}), ...(sparsePaths && sparsePaths.length > 0 ? { sparsePaths } : {}) };

    switch (type) {
      case "github":
      case "git": {
        const repo = str(source["repo"]);
        const rawUrl = str(source["url"]);
        if (type === "github" && (repo === undefined || !GITHUB_REPO.test(repo))) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose github source names no owner/repo`);
        if (type === "git" && rawUrl === undefined) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose git source names no url`);
        const url = type === "github" ? `https://github.com/${repo}.git` : rawUrl!;
        const recorded: LockedMarketplaceSource =
          type === "github"
            ? { source: "github", repo: repo!, ...repoFields, ...(builtIn && declared === undefined ? { builtIn: true as const } : {}) }
            : { source: "git", url: recordedGitUrl(rawUrl!), ...repoFields };
        const remote = gitRemote(url, this.options.localSources);
        if (!remote.ok) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, which ${remote.reason}`, { marketplace: recorded });
        const { repo: local, commit } = await this.commit(url, ref !== undefined && FULL_SHA.test(ref) ? { sha: ref } : ref !== undefined ? { ref } : {}).catch((error: Error) => {
          throw new Unpinned(`could not fetch its marketplace ${JSON.stringify(name)} from ${recorded.repo ?? recorded.url}: ${error.message}`, { marketplace: recorded });
        });
        const candidates = path !== undefined ? [path] : (MARKETPLACE_FILES[client] ?? MARKETPLACE_FILES["claude-code"]!);
        for (const candidate of candidates) {
          const inside = insidePath(candidate);
          if (inside === undefined) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose path ${JSON.stringify(candidate)} leaves the repository`, { marketplace: recorded });
          const bytes = await readPath(local, commit, inside, this.git(url)).catch((error: Error) => {
            throw new Unpinned(`could not read the marketplace ${JSON.stringify(name)}: ${error.message}`, { marketplace: recorded });
          });
          if (bytes === undefined) continue;
          const catalogue = parseCatalogue(name, bytes.toString("utf8"), recorded);
          return { recorded, commit, catalogue, files: { kind: "git", url, repo: local, commit, root: rootOf(inside) } };
        }
        throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, which has no ${candidates.join(" or ")} at ${commit.slice(0, 12)}`, { marketplace: recorded });
      }
      case "url": {
        const url = str(source["url"]);
        if (url === undefined) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose url source names no url`);
        const headers = isObject(source["headers"]) ? Object.fromEntries(Object.entries(source["headers"]).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
        const recorded: LockedMarketplaceSource = { source: "url", url: sanitizeUrl(url), ...(Object.keys(headers).length > 0 ? { headerKeys: Object.keys(headers).sort() } : {}) };
        const bytes = await download(url, { maxBytes: MAX_MARKETPLACE_BYTES, timeoutMs: Math.min(this.options.timeoutMs, 30_000), headers, allowLocal: this.options.localSources }).catch((error: Error) => {
          throw new Unpinned(`could not fetch its marketplace ${JSON.stringify(name)}: ${error.message}`, { marketplace: recorded });
        });
        const catalogue = parseCatalogue(name, bytes.toString("utf8"), recorded);
        // Only the file is fetched, so a relative path in it resolves nowhere, in any client.
        return { recorded, catalogue, files: { kind: "none", why: "its marketplace is a single file fetched from a URL, so a relative path in it resolves nowhere, in any client" } };
      }
      case "file":
      case "directory": {
        const given = str(source["path"]);
        if (given === undefined) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose ${type} source names no path`);
        // A path in the repository as a client on macOS or Windows opens it, whatever its case.
        const found = isAbsolute(given) || given.startsWith("~") ? undefined : await locateIgnoringCase(this.options.projectRoot, given.replace(/\\/g, "/"));
        if (found?.found === "several") {
          throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)} at ${given}, which ${severalReason(found.paths, this.options.projectRoot)}`, { marketplace: { source: type, path: given } });
        }
        const located = await this.inRepository(found?.found === "one" ? found.path : given);
        const recorded: LockedMarketplaceSource = { source: type, path: located?.portable ?? given };
        if (located === undefined) {
          throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)} at ${given}, a path outside the repository, so it is on one machine and cannot be pinned`, { marketplace: recorded });
        }
        let file = located.absolute;
        if (type === "directory") {
          const inside = await locateIgnoringCase(located.absolute, ".claude-plugin/marketplace.json");
          if (inside.found === "several") throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose marketplace file ${severalReason(inside.paths, located.absolute)}`, { marketplace: recorded });
          file = inside.found === "one" ? inside.path : join(located.absolute, ".claude-plugin", "marketplace.json");
        }
        const text = await readRegularFile(file, MAX_MARKETPLACE_BYTES);
        if (typeof text !== "string") throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose ${relative(this.options.projectRoot, file).split(sep).join("/")} ${text.problem}`, { marketplace: recorded });
        const catalogue = parseCatalogue(name, text, recorded);
        // A file source's root is two levels up from it, as Claude Code takes it.
        const root = type === "file" ? resolve(located.absolute, "..", "..") : located.absolute;
        return { recorded, catalogue, files: { kind: "directory", root } };
      }
      case "settings": {
        const recorded: LockedMarketplaceSource = { source: "settings" };
        const plugins = source["plugins"];
        if (!Array.isArray(plugins)) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, declared inline in ${declared?.file ?? "the settings"} with no plugins list`, { marketplace: recorded });
        return { recorded, catalogue: { plugins }, files: { kind: "none", why: "its marketplace is declared inline in the settings, where Claude Code refuses a relative path" } };
      }
      case "npm":
        throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, an npm marketplace source, which Claude Code does not load ("NPM marketplace sources not yet implemented")`);
      default:
        throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose source type ${JSON.stringify(type)} no client this tool knows reads`);
    }
  }

  /** A path a settings file names, if it is inside the repository and reached without a symbolic link. */
  async inRepository(given: string): Promise<{ absolute: string; portable: string } | undefined> {
    if (given.startsWith("~")) return undefined;
    const root = await this.root();
    const absolute = isAbsolute(given) ? given : resolve(this.options.projectRoot, given);
    const real = await realpath(absolute).catch(() => undefined);
    if (real === undefined) return undefined;
    const fromRoot = relative(root, real);
    if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) return undefined;
    return { absolute: real, portable: fromRoot === "" ? "." : fromRoot.split(sep).join("/") };
  }
}

export function parseCatalogue(name: string, text: string, recorded: LockedMarketplaceSource): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose marketplace file is not valid JSON`, { marketplace: recorded });
  }
  if (!isObject(parsed) || !Array.isArray(parsed["plugins"])) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, whose marketplace file has no plugins list`, { marketplace: recorded });
  return parsed;
}

/** The directory a relative entry source names, relative to the marketplace root, or why it names none. */
function relativeDirectory(source: string, catalogue: Record<string, unknown>): string | { why: string } {
  if (source.includes("\\")) return { why: `has the source ${JSON.stringify(source)}, with a backslash, which Claude Code refuses on macOS and Linux` };
  let path: string;
  if (source === "." || source === "./") path = ".";
  else if (source.startsWith("./")) path = source.slice(2);
  else if (!source.includes("/")) {
    const pluginRoot = isObject(catalogue["metadata"]) ? str(catalogue["metadata"]["pluginRoot"]) : undefined;
    if (pluginRoot === undefined) return { why: `has the source ${JSON.stringify(source)}, which does not start with "./" and has no metadata.pluginRoot to resolve under` };
    path = posix.join(pluginRoot.replace(/^\.\//, ""), source);
  } else return { why: `has the source ${JSON.stringify(source)}, which does not start with "./"` };
  if (path === "." || path === "") return ".";
  const inside = insidePath(path);
  return inside ?? { why: `has the source ${JSON.stringify(source)}, which leaves the marketplace` };
}

/** Every entry of a directory in the repository, without following a link, as a tree. */
async function walk(dir: string): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [];
  const pending: string[] = [""];
  while (pending.length > 0) {
    const at = pending.pop()!;
    for (const name of await readdir(join(dir, at))) {
      if (at === "" && name === ".git") continue;
      const path = at === "" ? name : `${at}/${name}`;
      const absolute = join(dir, path);
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink()) entries.push({ path, kind: "symlink", target: await readlink(absolute) });
      else if (stat.isDirectory()) pending.push(path);
      else if (stat.isFile()) {
        entries.push({
          path,
          kind: "file",
          size: stat.size,
          read: async () => {
            const bytes = readRegularFileSync(absolute, MAX_ARTIFACT_BYTES);
            if (!Buffer.isBuffer(bytes)) throw new Unpinned(`has ${path}, which ${bytes.problem}`);
            return bytes;
          },
        });
      } else throw new Unpinned(`has ${path}, which is not a regular file, a directory or a link`);
      if (entries.length > MAX_PLUGIN_FILES) throw new Unpinned(`has more than ${MAX_PLUGIN_FILES} files`);
    }
  }
  return entries;
}

/** A value that is an address, with a scheme: `https://`, `git+ssh://`. */
const ADDRESS = /^\s*[a-z][a-z0-9+.-]*:\/\//i;

/**
 * The entry source, as an acknowledgement records it: where it points, never what that resolved to,
 * with what the lock leaves out of a server's address and command left out of it.
 *
 * The record is `whence.origin`, which `init --allow-unreachable` and `review` write into
 * `mcp.lock`'s `unaudited`, and `push` sends. Only `url` was read as an address, so a `registry`, a
 * URL given as a `package` or as the source itself, and Devin's string entry kept the userinfo and
 * query a token is written into, and a `command` source kept its arguments. Found in an audit.
 */
export function whereOf(source: unknown): JsonObject | undefined {
  if (typeof source === "string") return { source: sourceText(source) };
  if (!isObject(source)) return undefined;
  const kept: JsonObject = {};
  for (const key of ["source", "repo", "url", "path", "ref", "sha", "package", "version", "registry", "sha256", "command", "timeout", "mode"]) {
    const value = source[key];
    if (typeof value === "number") kept[key] = value;
    else if (typeof value === "string") kept[key] = key === "command" ? redactCommand(value) : key === "url" || ADDRESS.test(value) ? sanitizeUrl(value) : value;
  }
  return kept;
}

/**
 * A string source: a relative path or `owner/repo` as written, and an address as sanitizeUrl leaves
 * one. Devin's `<address>#<directory>` keeps its directory, read as a cwd is, since which directory
 * of the repository is part of where the plugin comes from.
 */
function sourceText(source: string): string {
  if (!ADDRESS.test(source)) return source;
  const text = source.trim();
  const hash = text.indexOf("#");
  return hash < 0 ? sanitizeUrl(text) : `${sanitizeUrl(text.slice(0, hash))}#${redactCwd(text.slice(hash + 1))}`;
}

export interface Fetched {
  entries: TreeEntry[];
  origin: LockedPluginOrigin;
}

export async function fetchSource(source: unknown, marketplace: Marketplace, fetches: Fetches, options: Pick<FetchOptions, "timeoutMs" | "localSources">): Promise<Fetched> {
  if (typeof source === "string") {
    const dir = relativeDirectory(source, marketplace.catalogue);
    if (typeof dir !== "string") throw new Unpinned(dir.why);
    const files = marketplace.files;
    if (files.kind === "none") throw new Unpinned(`has the relative source ${JSON.stringify(source)}, and ${files.why}`);
    const origin: LockedPluginOrigin = { type: "relative", path: dir, ...(marketplace.commit ? { commit: marketplace.commit } : {}) };
    if (files.kind === "git") {
      const url = files.url;
      files.entries ??= await fetches.entries(url, files.repo, files.commit);
      const at = files.root === "" ? dir : dir === "." ? files.root : `${files.root}/${dir}`;
      const exact = files.entries.find((entry) => entry.path === at);
      if (exact?.kind === "symlink") throw new Unpinned(`has the source ${JSON.stringify(source)}, which is a symbolic link in the marketplace; Claude Code does not read a source that is or passes through one`);
      if (exact?.kind === "submodule") throw new Unpinned(`has the source ${JSON.stringify(source)}, which is a git submodule; submodules are not fetched, so its files cannot be pinned`);
      const selected = under(files.entries, at === "." ? "" : at);
      if (selected.length === 0 && at !== "." && at !== "") throw new Unpinned(`has the source ${JSON.stringify(source)}, which is not in the marketplace at ${files.commit.slice(0, 12)}`);
      return { entries: await fetches.load(url, files.repo, selected), origin };
    }
    /*
     * `files.root` is a real path, so a source reached without a link has a real path of its own that
     * matches it. Each name in the source is matched ignoring case first, as a client on macOS or
     * Windows opens it, so the path compared is the one on disk.
     */
    const found = dir === "." ? { found: "one" as const, path: files.root } : await locateIgnoringCase(files.root, dir);
    if (found.found === "several") throw new Unpinned(`has the source ${JSON.stringify(source)}, which ${severalReason(found.paths, files.root)}`);
    const expected = found.found === "one" ? found.path : resolve(files.root, dir);
    const real = await realpath(expected).catch(() => undefined);
    if (real === undefined) throw new Unpinned(`has the source ${JSON.stringify(source)}, which is not in the repository`);
    // Codex's in-repo local plugins come through here too, so the reason names no client.
    if (real !== expected) throw new Unpinned(`has the source ${JSON.stringify(source)}, which is or passes through a symbolic link, so it cannot be pinned`);
    if ((await fetches.inRepository(real)) === undefined) throw new Unpinned(`has the source ${JSON.stringify(source)}, which is outside the repository, so it cannot be pinned`);
    const stat = await lstat(real).catch(() => undefined);
    if (stat === undefined || !stat.isDirectory()) throw new Unpinned(`has the source ${JSON.stringify(source)}, which is not a directory`);
    return { entries: await walk(real), origin };
  }

  if (!isObject(source)) throw new Unpinned("has no source");
  const type = source["source"];
  const sha = str(source["sha"]);
  const ref = str(source["ref"]);
  const requested = sha ?? ref;
  switch (type) {
    case "github":
    case "url":
    case "git-subdir": {
      let url: string;
      let location: Partial<LockedPluginOrigin>;
      if (type === "github") {
        const repo = str(source["repo"]);
        if (repo === undefined || !GITHUB_REPO.test(repo)) throw new Unpinned("has a github source with no owner/repo");
        url = `https://github.com/${repo}.git`;
        location = { type: "github", repo };
      } else {
        const given = str(source["url"]);
        if (given === undefined) throw new Unpinned(`has a ${type} source with no url`);
        // git-subdir takes GitHub's owner/repo shorthand too.
        url = type === "git-subdir" && GITHUB_REPO.test(given) ? `https://github.com/${given}.git` : given;
        location = { type, url: type === "git-subdir" && GITHUB_REPO.test(given) ? given : recordedGitUrl(given) };
      }
      let subdir = "";
      if (type === "git-subdir") {
        const path = str(source["path"]);
        const inside = path === undefined ? undefined : insidePath(path);
        if (inside === undefined) throw new Unpinned("has a git-subdir source with no path inside the repository");
        subdir = inside;
        location.path = inside;
      }
      const remote = gitRemote(url, options.localSources);
      if (!remote.ok) throw new Unpinned(remote.reason);
      if (sha !== undefined && !FULL_SHA.test(sha)) throw new Unpinned(`has the sha ${JSON.stringify(sha)}, which is not a full 40-character commit id`);
      const { repo, commit } = await fetches.commit(url, { ...(sha ? { sha } : {}), ...(ref ? { ref } : {}) }).catch((error: Error) => {
        throw new Unpinned(`could not be fetched from ${location.repo ?? location.url}: ${error.message}`);
      });
      const listed = await fetches.entries(url, repo, commit);
      const exact = listed.find((entry) => entry.path === subdir);
      if (exact !== undefined && exact.kind !== "file") throw new Unpinned(`has the path ${subdir}, which is a ${exact.kind === "symlink" ? "symbolic link" : "git submodule"} in the repository`);
      const selected = under(listed, subdir);
      if (subdir !== "" && selected.length === 0) throw new Unpinned(`has the path ${subdir}, which is not in the repository at ${commit.slice(0, 12)}`);
      return {
        entries: await fetches.load(url, repo, selected),
        origin: { ...location, type: location.type!, ...(requested ? { requested } : {}), commit },
      };
    }
    case "npm":
      return npmPlugin(source, { timeoutMs: options.timeoutMs, allowLocal: options.localSources });
    case "archive": {
      const url = str(source["url"]);
      if (url === undefined) throw new Unpinned("has an archive source with no url");
      const headers = isObject(source["headers"]) ? Object.fromEntries(Object.entries(source["headers"]).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
      const bytes = await download(url, { maxBytes: MAX_PLUGIN_BYTES, timeoutMs: options.timeoutMs, headers, allowLocal: options.localSources });
      const actual = createHash("sha256").update(bytes).digest("hex");
      const pinned = str(source["sha256"])?.toLowerCase();
      if (pinned !== undefined && pinned !== actual) {
        throw new Unpinned(`downloaded an archive whose sha256 (${actual.slice(0, 12)}…) is not the one its marketplace entry pins (${pinned.slice(0, 12)}…)`);
      }
      return { entries: zipEntries(bytes), origin: { type: "archive", url: sanitizeUrl(url), sha256: `sha256:${actual}` } };
    }
    case "command":
      throw new Unpinned(
        // Quoted as the lock records it (whereOf): the reason is printed, posted and sent by `push`.
        `has a command source: each machine runs ${JSON.stringify(redactCommand(str(source["command"]) ?? ""))} to produce the plugin, so there is nothing fixed to pin. stanchit never runs it`,
      );
    default:
      throw new Unpinned(`has a source of type ${JSON.stringify(type)}, which no client this tool knows reads`);
  }
}

function versionOf(texts: Record<string, string>, entry: Record<string, unknown>, manifests: readonly string[]): string | undefined {
  for (const file of manifests) {
    const text = own(texts, file);
    if (text === undefined) continue;
    try {
      const manifest = JSON.parse(text) as unknown;
      if (isObject(manifest) && typeof manifest["version"] === "string") return manifest["version"];
    } catch {
      // A manifest that does not parse is pinned like any file; it says no version.
    }
    break;
  }
  return str(entry["version"]);
}

/** What a pin is made of once its files are fetched: where it was named, where it came from, and its files. */
export interface PinParts {
  source: LockedPluginSource;
  marketplace: LockedPluginMarketplace;
  fetched: Fetched;
  /**
   * The marketplace's entry for the plugin, pinned as a file of its own because it can add hooks and
   * skills. Absent for a plugin named with no marketplace, as Devin's are: the entry is then in a
   * file the repository's review covers, or in a plugin manifest pinned as one of that plugin's files.
   */
  entry?: Record<string, unknown>;
  /** The plugin's manifests in the order its client reads them: the first present gives its version. */
  manifests: readonly string[];
  whence: LockedPluginWhence;
}

export interface Sealed {
  entry: LockedPlugin;
  signals: Record<string, SteeringSignal[]>;
  gaps: string[];
  /** The text of the plugin's manifests and JSON files, for a reader that needs more from them than the version. */
  texts: Record<string, string>;
  /** JSON files whose text was not kept; see `hashTree`. */
  textsNotKept: string[];
  /** The marketplace's entry for the plugin, where it has one. */
  marketplaceEntry?: Record<string, unknown>;
  /** Every path the pin holds. */
  paths: ReadonlySet<string>;
  /** The files its own servers run, and those they plainly load, read as text for the steering scan. */
  code: Record<string, CodeFile>;
  /** What was fetched, kept only when its own servers run its code, for the sandbox. */
  entries?: readonly TreeEntry[];
}

/** Hashes a fetched plugin's files and writes its pin. The same for every client from here on. */
export async function sealPlugin(parts: PinParts): Promise<Sealed> {
  const { whence, entry } = parts;
  let hashed;
  try {
    hashed = await hashTree(parts.fetched.entries, parts.manifests);
  } catch (error) {
    throw new Unpinned((error as Error).message, whence);
  }
  if (entry !== undefined && Object.hasOwn(hashed.files, MARKETPLACE_ENTRY_FILE)) {
    throw new Unpinned(`has a file of its own named ${MARKETPLACE_ENTRY_FILE}, the name the lock gives its marketplace entry`, whence);
  }

  // The entry is pinned as a file of its own, because under strict mode it can add hooks and skills.
  const files: Record<string, string> = entry !== undefined ? { [MARKETPLACE_ENTRY_FILE]: digest(toJson(entry)) } : {};
  for (const [path, hash] of Object.entries(hashed.files)) Object.defineProperty(files, path, { value: hash, enumerable: true, writable: true, configurable: true });
  const sorted: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) Object.defineProperty(sorted, path, { value: files[path], enumerable: true, writable: true, configurable: true });

  const gaps = [...hashed.gaps];
  if (entry !== undefined && typeof entry["headersHelper"] === "string") gaps.push("its marketplace entry sets a headersHelper command, which is never run here");
  const version = versionOf(hashed.texts, entry ?? {}, parts.manifests);
  /*
   * The files a server of the plugin runs, as any client reads its definitions, read as text from
   * the bytes just hashed: nothing is fetched again, written or run (`code.ts`). Here, because the
   * bytes are at hand only until the pin is sealed.
   */
  const run = pluginCodeFiles({ clients: [], files: hashed.files, texts: hashed.texts, textsNotKept: hashed.textsNotKept, ...(entry !== undefined ? { entry } : {}) });
  const code = run.length > 0 ? await readPluginCode(parts.fetched.entries, hashed.files, run) : {};
  const pinned: LockedPlugin = {
    kind: "plugin",
    source: parts.source,
    marketplace: parts.marketplace,
    origin: parts.fetched.origin,
    ...(version !== undefined ? { version } : {}),
    files: sorted,
    digest: "",
  };
  return {
    entry: reseal(pinned),
    signals: hashed.signals,
    gaps,
    texts: hashed.texts,
    textsNotKept: hashed.textsNotKept,
    ...(entry !== undefined ? { marketplaceEntry: entry } : {}),
    paths: new Set(Object.keys(sorted)),
    code,
    // Held only for a plugin whose servers run its code: anything else is let go as soon as it is pinned.
    ...(run.length > 0 ? { entries: parts.fetched.entries } : {}),
  };
}

/** A plugin enabled in `.claude/settings.json` or `.github/copilot/settings.json`, through its marketplace. */
export async function pinOne(plugin: EnabledPlugin, discovery: PluginDiscovery, fetches: Fetches, options: Pick<FetchOptions, "timeoutMs" | "localSources">): Promise<Sealed> {
  const conflict = discovery.conflicts.get(plugin.marketplace);
  if (conflict) {
    throw new Unpinned(
      `comes from the marketplace ${JSON.stringify(plugin.marketplace)}, which ${conflict.join(" and ")} declare differently. Copilot reads both files, so pinning one would vouch for the other; make them the same, or declare it once`,
    );
  }
  const marketplace = await fetches.marketplace(plugin.marketplace, discovery.marketplaces.get(plugin.marketplace));
  const listed = (marketplace.catalogue["plugins"] as unknown[]).filter((candidate): candidate is Record<string, unknown> => isObject(candidate) && candidate["name"] === plugin.name);
  if (listed.length === 0) throw new Unpinned(`is not in its marketplace ${JSON.stringify(plugin.marketplace)}${marketplace.commit ? ` at ${marketplace.commit.slice(0, 12)}` : ""}`, { marketplace: marketplace.recorded });
  if (listed.length > 1) throw new Unpinned(`is listed ${listed.length} times in its marketplace ${JSON.stringify(plugin.marketplace)}, and a client would refuse the duplicate`, { marketplace: marketplace.recorded });
  const entry = listed[0]!;
  const where = whereOf(entry["source"]);
  const whence: LockedPluginWhence = { marketplace: marketplace.recorded, ...(where ? { origin: where } : {}) };

  let fetched: Fetched;
  try {
    fetched = await fetchSource(entry["source"], marketplace, fetches, options);
  } catch (error) {
    throw new Unpinned((error as Error).message, whence);
  }
  const [first, ...rest] = plugin.files;
  return sealPlugin({
    source: { client: plugin.client, file: first!, scope: "project", ...(rest.length > 0 ? { alsoIn: rest } : {}) },
    marketplace: { source: marketplace.recorded, ...(marketplace.commit ? { commit: marketplace.commit } : {}) },
    fetched,
    entry,
    manifests: MANIFEST_FILES,
    whence,
  });
}

/** A failure as the capture reports it, from whatever was thrown. */
export function failureOf(key: string, error: unknown): PluginFailure {
  const unpinned = error instanceof Unpinned ? error : new Unpinned((error as Error).message);
  return { key, reason: unpinned.message, ...(unpinned.whence ? { whence: unpinned.whence } : {}) };
}

/**
 * Records a sealed pin in a reader's result, with what its MCP servers are read from when the
 * clients that enable it are given.
 */
export function record(
  result: ReaderResult,
  key: string,
  sealed: Pick<Sealed, "entry" | "signals" | "gaps"> & Partial<Pick<Sealed, "texts" | "textsNotKept" | "marketplaceEntry" | "code" | "entries">>,
  clients?: readonly PluginClient[],
): void {
  Object.defineProperty(result.subjects, key, { value: sealed.entry, enumerable: true, writable: true, configurable: true });
  if (Object.keys(sealed.signals).length > 0) Object.defineProperty(result.signals, key, { value: sealed.signals, enumerable: true, writable: true, configurable: true });
  if (sealed.gaps.length > 0) Object.defineProperty(result.gaps, key, { value: sealed.gaps, enumerable: true, writable: true, configurable: true });
  if (clients !== undefined && clients.length > 0) {
    const definitions: PluginDefinitionFiles = {
      clients: [...clients],
      files: sealed.entry.files,
      texts: sealed.texts ?? {},
      textsNotKept: sealed.textsNotKept ?? [],
      ...(sealed.marketplaceEntry !== undefined ? { entry: sealed.marketplaceEntry } : {}),
      ...(sealed.code !== undefined && Object.keys(sealed.code).length > 0 ? { code: sealed.code } : {}),
      ...(sealed.entries !== undefined ? { entries: sealed.entries } : {}),
    };
    Object.defineProperty(result.definitions, key, { value: definitions, enumerable: true, writable: true, configurable: true });
  }
}

/**
 * The clients that enable a plugin the settings files name. `.claude/settings.json` is read by
 * Claude Code and by Copilot CLI, which reads both files and merges them; `.github/copilot/settings.json`
 * by Copilot alone.
 */
export function settingsClients(files: readonly string[]): PluginClient[] {
  const clients = new Set<PluginClient>();
  for (const file of files) {
    if (file === ".claude/settings.json") clients.add("claude-code").add("copilot");
    else clients.add("copilot");
  }
  return PLUGIN_CLIENTS.filter((client) => clients.has(client));
}

/** Every plugin `.claude/settings.json` and `.github/copilot/settings.json` enable, pinned or reported. */
export async function pinSettingsPlugins(discovery: PluginDiscovery, fetches: Fetches, options: Pick<FetchOptions, "timeoutMs" | "localSources">): Promise<ReaderResult> {
  const result = emptyReaderResult();
  result.problems.push(...discovery.problems);
  result.filesRead.push(...discovery.filesRead);
  for (const plugin of discovery.enabled) {
    try {
      record(result, plugin.key, await pinOne(plugin, discovery, fetches, options), settingsClients(plugin.files));
    } catch (error) {
      result.failures.push(failureOf(plugin.key, error));
    }
  }
  return result;
}
