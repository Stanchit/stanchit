/**
 * The plugins Codex installs for a repository: those its `.codex/config.toml` enables, from the
 * repository's own marketplace or from a marketplace Codex knows without being told.
 *
 * From Codex's source (github.com/openai/codex, codex-rs, main on 7 December 2026) and its plugin
 * docs (developers.openai.com/codex/plugins/build):
 * - `[plugins."<plugin>@<marketplace>"]` in config names a plugin (`PluginId::parse`, split at the
 *   last `@`; a plugin name is letters, digits, `.`, `_` and `-`, a marketplace name the same
 *   without `.`). Its `enabled` defaults to `[plugins._default] enabled`, which defaults to true
 *   (`PluginsConfigToml::allows_plugin`, core-plugins/src/loader.rs): only `enabled = false` turns a
 *   plugin off, so a table without `enabled` is a plugin that loads. A key that is not
 *   `name@marketplace` loads nothing.
 * - The repository's marketplace is the first of `.agents/plugins/marketplace.json`,
 *   `.agents/plugins/api_marketplace.json`, `.claude-plugin/marketplace.json` and
 *   `.cursor-plugin/marketplace.json` at its root (`MARKETPLACE_MANIFEST_RELATIVE_PATHS` and
 *   `find_marketplace_manifest_path`, core-plugins/src/marketplace.rs), named by its `name`.
 * - An entry's source is a local path (a string, or `{ "source": "local", "path" }`, starting with
 *   `./`, resolved against the marketplace root), `url` (a git repository, with an optional `path`),
 *   `git-subdir`, or `npm`. `sha` wins over `ref`. Any other type, `github` included, is skipped.
 * - Codex's own marketplaces: `openai-curated` and `openai-api-curated`, synced from
 *   https://github.com/openai/plugins.git at its default branch (`OPENAI_PLUGINS_GIT_URL`,
 *   core-plugins/src/startup_sync.rs), from `.agents/plugins/marketplace.json` and
 *   `.agents/plugins/api_marketplace.json` in it (names in core-plugins/src/lib.rs).
 *
 * What is pinned, and what is not:
 * - Every plugin the project's config enables: a git or npm source, a local path in a marketplace
 *   outside the repository, and a local path in the repository's own marketplace. A plugin listed
 *   but not enabled is not pinned: nothing loads it.
 * - A local path in the repository's own marketplace is pinned as phase 1 pins a plugin in an
 *   in-repo marketplace, by the same walk (`fetchSource`), so the lock lists every plugin that loads
 *   and a pull request that edits one goes through `review`. One that is or passes through a
 *   symbolic link, and so one that reaches outside the repository, cannot be pinned. One that does
 *   not exist is skipped, as Codex skips it, and said as a note.
 * - A source Codex skips (`github`, or any other type) installs nothing, so nothing is pinned, and
 *   it is said as a note: a pin would fail `check` on upstream changes to files nobody loads.
 *
 * How each fits a lock that CLI 0.21.0 reads, with no new field: the key is
 * `plugin:<name>@codex:<marketplace>`, which no phase 1 key can be (none has a `:` after the
 * prefix); the repository's marketplace is a `file` source with its path, Codex's own a `github`
 * source with `builtIn`; a local path in the repository's marketplace is a `relative` origin with
 * the plugin's folder from the repository root and no commit, as phase 1 records one in an in-repo
 * marketplace; the entry is pinned as `marketplace-entry.json`, as phase 1 pins one, because with
 * no manifest of its own a local plugin takes its manifest from the entry.
 */
import { relative, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { tomlReason } from "../config/discover";
import { withoutBom } from "../config/jsonc";
import { caseLocator, severalReason, type Located } from "../lib/case-paths";
import { readProjectFile } from "../lock/files";
import { pluginKey, type LockedMarketplaceSource, type LockedPluginSource, type LockedPluginWhence } from "../lock/types";
import { own } from "../lib/own";
import { MAX_MARKETPLACE_BYTES } from "./git";
import { emptyReaderResult, failureOf, fetchSource, GITHUB_REPO, isObject, parseCatalogue, record, sealPlugin, str, Unpinned, whereOf, type Fetched, type Fetches, type FetchOptions, type Marketplace, type ReaderResult } from "./resolve";
import { CODEX_MANIFEST_FILES, CODEX_MARKETPLACE_FILES } from "@stanchit/core/plugins/paths";

export const CODEX_CONFIG_FILE = ".codex/config.toml";
// Where Codex reads a marketplace and a plugin's manifest: in @stanchit/core, which the control plane reads too.
export { CODEX_MANIFEST_FILES, CODEX_MARKETPLACE_FILES };

export interface BuiltInMarketplace {
  repo: string;
  /** The marketplace file in the repository. */
  path: string;
  /** Where to fetch it, when that is not `https://github.com/<repo>.git`. Tests only, to stay off the network. */
  url?: string;
}

/** The marketplaces Codex knows without being told, each confirmed from its source (see above). */
export const CODEX_BUILT_IN_MARKETPLACES: Readonly<Record<string, BuiltInMarketplace>> = {
  "openai-curated": { repo: "openai/plugins", path: ".agents/plugins/marketplace.json" },
  "openai-api-curated": { repo: "openai/plugins", path: ".agents/plugins/api_marketplace.json" },
};

/** `PluginId::parse`: split at the last `@`, each side held to `validate_plugin_segment`. */
export function codexPluginId(id: string): { name: string; marketplace: string } | undefined {
  const at = id.lastIndexOf("@");
  if (at <= 0 || at === id.length - 1) return undefined;
  const name = id.slice(0, at);
  const marketplace = id.slice(at + 1);
  const nameOk = /^[A-Za-z0-9_.-]+$/.test(name) && !name.startsWith(".") && !name.endsWith(".") && !name.includes("..");
  return nameOk && /^[A-Za-z0-9_-]+$/.test(marketplace) ? { name, marketplace } : undefined;
}

interface Enabled {
  key: string;
  name: string;
  marketplace: string;
  /** A ChatGPT-hosted plugin, served by OpenAI's plugin service. */
  remote?: string;
}

type Locate = (root: string, relativePath: string) => Promise<Located>;

/**
 * A file in the repository as Codex on macOS or Windows opens it, whatever its case
 * (`lib/case-paths.ts`): its text and its path as committed, nothing when it is not there, or the
 * problem with it, two names for it among them. Never through a link out of the repository.
 */
async function repositoryFile(projectRoot: string, written: string, locate: Locate, max?: number): Promise<{ file: string; text: string } | { file: string; problem: string } | undefined> {
  const found = await locate(projectRoot, written);
  if (found.found === "none") return undefined;
  if (found.found === "several") return { file: written, problem: severalReason(found.paths, projectRoot) };
  const file = relative(projectRoot, found.path).split(sep).join("/");
  const text = await readProjectFile(found.path, projectRoot, max);
  if (typeof text === "string") return { file, text };
  return text.problem === "does not exist" ? undefined : { file, problem: text.problem };
}

/** The plugins the project's config turns on, and the config's path, or nothing when it has no config. */
async function enabledIn(projectRoot: string, result: ReaderResult, locate: Locate): Promise<{ file: string; enabled: Enabled[] }> {
  const read = await repositoryFile(projectRoot, CODEX_CONFIG_FILE, locate);
  if (read === undefined) return { file: CODEX_CONFIG_FILE, enabled: [] };
  const file = read.file;
  if ("problem" in read) {
    result.problems.push({ file, reason: read.problem });
    return { file, enabled: [] };
  }
  let config: unknown;
  try {
    config = parseToml(withoutBom(read.text));
  } catch (error) {
    result.problems.push({ file, reason: `not valid TOML: ${tomlReason(error)}` });
    return { file, enabled: [] };
  }
  result.filesRead.push(file);
  const plugins = isObject(config) ? own(config, "plugins") : undefined;
  if (plugins === undefined) return { file, enabled: [] };
  if (!isObject(plugins)) {
    result.problems.push({ file, reason: "plugins is not a table" });
    return { file, enabled: [] };
  }
  const fallback = own(plugins, "_default");
  const onByDefault = !(isObject(fallback) && own(fallback, "enabled") === false);
  const enabled: Enabled[] = [];
  for (const [id, settings] of Object.entries(plugins)) {
    if (id === "_default" || !isObject(settings)) continue;
    const explicit = own(settings, "enabled");
    if (!(typeof explicit === "boolean" ? explicit : onByDefault)) continue;
    const parts = codexPluginId(id);
    // Not `name@marketplace`, such as the docs' `[plugins."my-plugin".mcp_servers.docs]`: Codex loads no plugin from it.
    if (parts === undefined) continue;
    const remote = str(own(settings, "remote_plugin_id"));
    enabled.push({ key: pluginKey(parts.name, `codex:${parts.marketplace}`), ...parts, ...(remote ? { remote } : {}) });
  }
  return { file, enabled: enabled.sort((a, b) => a.key.localeCompare(b.key)) };
}

interface Catalogue {
  marketplace: Marketplace;
  /** The marketplace file, for naming where a plugin is listed. */
  file: string;
  /** In the repository: a local path there that does not exist is skipped, as Codex skips it. */
  inRepository: boolean;
}

/**
 * The repository's marketplace: the first file Codex would read, read in place. Its root, where a
 * local path resolves, is the repository's (`root`, its real path), whichever of the four it is.
 */
async function repositoryMarketplace(projectRoot: string, root: string, result: ReaderResult, locate: Locate): Promise<{ name: string; catalogue: Catalogue } | { file: string; problem: string } | undefined> {
  for (const written of CODEX_MARKETPLACE_FILES) {
    const read = await repositoryFile(projectRoot, written, locate, MAX_MARKETPLACE_BYTES);
    if (read === undefined) continue;
    const file = read.file;
    if ("problem" in read) return { file, problem: read.problem };
    result.filesRead.push(file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(withoutBom(read.text));
    } catch {
      return { file, problem: "is not valid JSON" };
    }
    if (!isObject(parsed) || typeof parsed["name"] !== "string" || !Array.isArray(parsed["plugins"])) return { file, problem: "has no name or no plugins list" };
    const recorded: LockedMarketplaceSource = { source: "file", path: file };
    return {
      name: parsed["name"],
      catalogue: { file, inRepository: true, marketplace: { recorded, catalogue: parsed, files: { kind: "directory", root } } },
    };
  }
  return undefined;
}

/** One of Codex's own marketplaces, fetched at its default branch as Codex syncs it. */
async function builtInMarketplace(name: string, builtIn: BuiltInMarketplace, fetches: Fetches): Promise<Catalogue> {
  const url = builtIn.url ?? `https://github.com/${builtIn.repo}.git`;
  const recorded: LockedMarketplaceSource = { source: "github", repo: builtIn.repo, path: builtIn.path, builtIn: true };
  const { repo, commit } = await fetches.commit(url, {}).catch((error: Error) => {
    throw new Unpinned(`could not fetch its marketplace ${JSON.stringify(name)} from ${builtIn.repo}: ${error.message}`, { marketplace: recorded });
  });
  const bytes = await fetches.file(url, repo, commit, builtIn.path).catch((error: Error) => {
    throw new Unpinned(`could not read the marketplace ${JSON.stringify(name)}: ${error.message}`, { marketplace: recorded });
  });
  if (bytes === undefined) throw new Unpinned(`comes from the marketplace ${JSON.stringify(name)}, which has no ${builtIn.path} at ${commit.slice(0, 12)}`, { marketplace: recorded });
  const catalogue = parseCatalogue(name, bytes.toString("utf8"), recorded);
  // The marketplace root is the repository's: `.agents/plugins/` is the layout, not the root.
  return { file: `${builtIn.repo}:${builtIn.path}`, inRepository: false, marketplace: { recorded, commit, catalogue, files: { kind: "git", url, repo, commit, root: "" } } };
}

/**
 * A local source's path below the marketplace root, as `resolve_local_plugin_source_path` takes it,
 * or nothing when Codex refuses it: `.` or `./` for the root, else `./` and normal segments only,
 * except in a `.cursor-plugin` marketplace, where the `./` may be left off.
 */
function localPath(path: string, file: string): string | undefined {
  if (path === "." || path === "./") return ".";
  // The file as committed, which may differ in case from the name Codex opened it by.
  const relative = path.startsWith("./") ? path.slice(2) : file.toLowerCase().endsWith(".cursor-plugin/marketplace.json") ? path : undefined;
  if (relative === undefined || relative.startsWith("/") || relative.includes("\\")) return undefined;
  const parts = relative.split("/").filter((part) => part !== "");
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) return undefined;
  return parts.join("/");
}

/** A git source's URL as `normalize_git_plugin_source_url` takes it, ready to fetch. */
function gitUrl(url: string): string {
  const given = url.trim();
  if (/^https?:\/\//.test(given) || given.startsWith("ssh://") || given.startsWith("file://") || (given.startsWith("git@") && given.includes(":"))) return given;
  if (/^\.\.?[/\\]/.test(given) || given.startsWith("/")) {
    throw new Unpinned(`names the git repository ${given} by a path on disk, which is on one machine, so it cannot be pinned`);
  }
  if (GITHUB_REPO.test(given)) return `https://github.com/${given.replace(/\.git$/, "")}.git`;
  throw new Unpinned(`names the git URL ${JSON.stringify(given)}, which Codex refuses`);
}

type Plan = { pin: (fetches: Fetches, options: FetchOptions) => Promise<Fetched> } | { skip: string };

/** What to do with an entry's source: fetch it, or say Codex installs nothing from it. */
async function plan(source: unknown, catalogue: Catalogue, projectRoot: string, locate: Locate): Promise<Plan> {
  const local = typeof source === "string" ? source : isObject(source) && source["source"] === "local" ? str(source["path"]) : undefined;
  if (typeof source === "string" || (isObject(source) && source["source"] === "local")) {
    const path = local === undefined ? undefined : localPath(local, catalogue.file);
    if (path === undefined) return { skip: `has the local path ${JSON.stringify(local ?? "")}, which Codex refuses, so it installs nothing from it` };
    // Codex on macOS or Windows installs a folder whose name differs only in case, so only no match at all is nothing to install.
    if (catalogue.inRepository && (await locate(projectRoot, path)).found === "none") {
      return { skip: `has the local path ${JSON.stringify(local)}, which is not in the repository, so Codex has nothing to install` };
    }
    // In the repository, phase 1's walk: a link, a path outside the repository, too many files or too many bytes cannot be pinned.
    return { pin: (f, options) => fetchSource(path === "." ? "." : `./${path}`, catalogue.marketplace, f, options) };
  }
  if (!isObject(source)) return { skip: "has no source Codex reads, so it installs nothing from it" };
  const type = source["source"];
  switch (type) {
    case "url":
    case "git-subdir": {
      const given = str(source["url"]);
      if (given === undefined) return { skip: `has a ${type} source with no url, which Codex refuses, so it installs nothing from it` };
      const url = gitUrl(given);
      const path = typeof source["path"] === "string" ? source["path"].trim() : undefined;
      if (path === "") return { skip: `has a ${type} source with an empty path, which Codex refuses, so it installs nothing from it` };
      // `normalize_optional_git_selector`: trimmed, and an empty one is none.
      const selector = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
      const sha = selector(source["sha"]);
      const ref = selector(source["ref"]);
      const selectors = { ...(sha ? { sha } : {}), ...(ref ? { ref } : {}) };
      // A `url` source with a `path` is a subfolder, as `git-subdir` is; it is recorded under the type the entry gives.
      const object = type === "git-subdir" || path !== undefined ? { source: "git-subdir", url, path, ...selectors } : { source: "url", url, ...selectors };
      return {
        pin: async (f, options) => {
          const fetched = await fetchSource(object, catalogue.marketplace, f, options);
          return type === "url" ? { ...fetched, origin: { ...fetched.origin, type: "url" } } : fetched;
        },
      };
    }
    case "npm":
      return { pin: (f, options) => fetchSource(source, catalogue.marketplace, f, options) };
    case "github":
      return { skip: "has a github source, which Codex does not install (it reads local, url, git-subdir and npm sources), so it is not pinned" };
    default:
      return { skip: `has a source of type ${JSON.stringify(type)}, which Codex does not install, so it is not pinned` };
  }
}

/** Every plugin `.codex/config.toml` enables, pinned or reported. */
export async function captureCodex(fetches: Fetches, options: FetchOptions, builtIns: Readonly<Record<string, BuiltInMarketplace>> = CODEX_BUILT_IN_MARKETPLACES): Promise<ReaderResult> {
  const result = emptyReaderResult();
  const locate = caseLocator();
  const { file: configFile, enabled } = await enabledIn(options.projectRoot, result, locate);
  if (enabled.length === 0) return result;
  // Read only once something is enabled: a marketplace on its own lists plugins and installs none.
  const repository = await repositoryMarketplace(options.projectRoot, await fetches.root(), result, locate);
  const catalogues = new Map<string, Promise<Catalogue>>();
  const source: LockedPluginSource = { client: "codex", file: configFile, scope: "project" };

  for (const plugin of enabled) {
    let whence: LockedPluginWhence | undefined;
    try {
      if (plugin.remote !== undefined) {
        throw new Unpinned(`is a ChatGPT-hosted plugin (remote_plugin_id ${JSON.stringify(plugin.remote)}), served by OpenAI's plugin service rather than from a source anyone can fetch, so it cannot be pinned`);
      }
      let catalogue: Catalogue;
      if (repository !== undefined && "name" in repository && repository.name === plugin.marketplace) {
        catalogue = repository.catalogue;
      } else if (own(builtIns, plugin.marketplace) !== undefined) {
        let pending = catalogues.get(plugin.marketplace);
        if (pending === undefined) {
          pending = builtInMarketplace(plugin.marketplace, own(builtIns, plugin.marketplace)!, fetches);
          catalogues.set(plugin.marketplace, pending);
        }
        catalogue = await pending;
      } else {
        const theirs =
          repository === undefined ? "the repository has no marketplace" : "name" in repository ? `the repository's is ${JSON.stringify(repository.name)} (${repository.catalogue.file})` : `the repository's ${repository.file} ${repository.problem}`;
        throw new Unpinned(
          `comes from the marketplace ${JSON.stringify(plugin.marketplace)}, which is neither the repository's (${theirs}) nor one Codex knows without being told (${Object.keys(builtIns).join(", ")}); a marketplace on one person's machine cannot be pinned`,
        );
      }

      const marketplace = catalogue.marketplace;
      whence = { marketplace: marketplace.recorded };
      const listed = (marketplace.catalogue["plugins"] as unknown[]).filter((candidate): candidate is Record<string, unknown> => isObject(candidate) && candidate["name"] === plugin.name);
      if (listed.length === 0) throw new Unpinned(`is not in its marketplace ${JSON.stringify(plugin.marketplace)} (${catalogue.file}${marketplace.commit ? ` at ${marketplace.commit.slice(0, 12)}` : ""})`, whence);
      if (listed.length > 1) throw new Unpinned(`is listed ${listed.length} times in its marketplace ${JSON.stringify(plugin.marketplace)}, so which one Codex installs depends on which it can read`, whence);
      const entry = listed[0]!;
      const where = whereOf(entry["source"]);
      whence = { marketplace: marketplace.recorded, ...(where ? { origin: where } : {}) };

      const next = await plan(entry["source"], catalogue, options.projectRoot, locate);
      if ("skip" in next) {
        result.notes.push(`${plugin.key} is enabled in ${configFile} and listed in ${catalogue.file}, but ${next.skip}.`);
        continue;
      }
      const fetched = await next.pin(fetches, options).catch((error: Error) => {
        throw new Unpinned(error.message, whence);
      });
      record(
        result,
        plugin.key,
        await sealPlugin({
          source,
          marketplace: { source: marketplace.recorded, ...(marketplace.commit ? { commit: marketplace.commit } : {}) },
          fetched,
          entry,
          manifests: CODEX_MANIFEST_FILES,
          whence,
        }),
        ["codex"],
      );
    } catch (error) {
      const failure = failureOf(plugin.key, error);
      result.failures.push(failure.whence || whence === undefined ? failure : { ...failure, whence });
    }
  }
  return result;
}
