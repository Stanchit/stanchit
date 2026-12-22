/**
 * The plugins Devin installs for a repository: `requiredPlugins` and `optionalPlugins` in its
 * `.devin/config.json`, and every plugin those require in turn.
 *
 * From Devin's plugin docs (docs.devin.ai/cli/extensibility/plugins/overview.md and
 * docs.devin.ai/product-guides/plugins.md, read 7 December 2026):
 * - The repository level of Devin's plugin governance is the three lists in `.devin/config.json`,
 *   which Devin finds by walking up from the working directory; here, the project root's file.
 *   `forbiddenPlugins` names nothing to install and is not read.
 * - An entry is `"owner/repo"`, a git URL (`https://`, `git@`, `ssh://`), or an object:
 *   `{ "source": "github", "repo" }`, `{ "source": "url", "url" }` or
 *   `{ "source": "git-subdir", "url", "path" }`, each with a `sha` (a pin) or a `ref` (a branch or
 *   tag, re-resolved on every refresh), never both. With neither it tracks the default branch. The
 *   install command takes `owner/repo#path/to/plugin` for a plugin below the root, and an entry
 *   "is a source", so a string with `#path` is read as a `git-subdir`.
 * - `{ "source": "account-upload", "bundleId" }` names a plugin uploaded to Devin, whose files are
 *   held by Devin: there is nothing anyone else can fetch, so it cannot be pinned.
 * - Installing a plugin installs its `requiredPlugins`, recursively. A plugin declares them in its
 *   manifest, which Devin takes from `.devin-plugin/plugin.json`, else `.claude-plugin/plugin.json`,
 *   else a root `plugin.json`. A plugin's own `optionalPlugins` are an allow-list and are not
 *   installed with it, so they are not followed.
 * - Repository-level `optionalPlugins` are an allow-list too and are not installed automatically.
 *   They are pinned anyway: the repository endorses them, a developer installs one with a command,
 *   and its required plugins come with it.
 * - Every spelling of one GitHub repository (`owner/repo`, its HTTPS URL, with or without `.git`,
 *   its SSH form) is one plugin.
 *
 * How each fits a lock that CLI 0.21.0 reads, with no new field:
 * - The key is `plugin:<name>@devin:<source>`: the source as Devin's install command writes it
 *   (`owner/repo`, `host/path`, with `#path` for a subfolder), without `sha` or `ref`, so a moved
 *   pin is `plugin.source.changed` and never a removal and an addition. `<name>` is the repository's
 *   or subfolder's last segment. No phase 1 key has a `:` after `plugin:`, so they cannot collide.
 * - There is no marketplace: `marketplace.source` is `{ "source": "settings" }`, an entry written
 *   inline in a settings file, which 0.21.0 accepts. There is no `marketplace-entry.json` either:
 *   a top-level entry is in the repository's own file, which review covers, and a required plugin's
 *   entry is in the requiring plugin's manifest, which is pinned as one of that plugin's files.
 * - `source.file` says where the plugin was named: `.devin/config.json`, or for a plugin another
 *   one requires, `<that plugin's key> › <its manifest>`, the way a report names a file in a plugin.
 *   `alsoIn` lists the other places that name it.
 */
import { parseJsonc, withoutBom } from "../config/jsonc";
import { pluginKey, type LockedPluginWhence } from "../lock/types";
import { listedLocator, severalInPluginReason } from "../lib/case-paths";
import { own } from "../lib/own";
import { reseal } from "@stanchit/core";
import { emptyReaderResult, failureOf, fetchSource, GITHUB_REPO, isObject, record, sealPlugin, str, Unpinned, whereOf, type Fetches, type FetchOptions, type Marketplace, type ReaderResult, type Sealed } from "./resolve";
import { readSettings } from "./settings";
import { insidePath } from "./tree";

export const DEVIN_CONFIG_FILE = ".devin/config.json";
/** The lists that install a plugin, or endorse one for installing. `forbiddenPlugins` installs nothing. */
const DEVIN_LISTS = ["requiredPlugins", "optionalPlugins"] as const;
/** Where Devin reads a plugin's manifest, in the order it prefers them. */
export const DEVIN_MANIFEST_FILES: readonly string[] = [".devin-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"];
/**
 * How many levels of required plugins below `.devin/config.json` are followed: the config's own
 * entries are level 1. Devin documents no limit; past this one a plugin is reported as not pinned,
 * which leaves the audit incomplete rather than quietly short.
 */
export const MAX_REQUIRED_DEPTH = 8;
/** How many Devin plugins one project may bring in before the rest are reported rather than fetched. */
export const MAX_DEVIN_PLUGINS = 200;

const SETTINGS = { source: "settings" } as const;
/** Devin names a plugin by its repository, so a relative path never resolves; `fetchSource` is only given objects. */
const NO_MARKETPLACE: Marketplace = { recorded: SETTINGS, catalogue: { plugins: [] }, files: { kind: "none", why: "Devin names a plugin by its repository, never by a path" } };

/** A repository path without the slash or `.git` it may end with. */
function trimRepo(path: string): string {
  return path.replace(/\/+$/, "").replace(/\.git$/i, "");
}

/** `owner/repo` for any spelling of a github.com repository, which Devin treats as one plugin, or nothing. */
function githubIdentity(url: string): string | undefined {
  const match = /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

/** A git URL as the readable half of a key: no scheme, userinfo, query or `.git`. Nothing for what is not a git URL. */
function urlIdentity(url: string): string | undefined {
  const github = githubIdentity(url);
  if (github !== undefined) return github;
  const scp = /^[\w.-]+@([\w.-]+):([^\s]+)$/.exec(url);
  if (scp && !url.includes("://")) return `${scp[1]!.toLowerCase()}/${trimRepo(scp[2]!.replace(/^\/+/, ""))}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  // Left percent-encoded: decoding can throw on a malformed escape, and could put a control character in a key.
  // A file URL is refused when it is fetched, outside tests; it still needs a key to be reported under.
  if (parsed.protocol === "file:") return trimRepo(parsed.pathname);
  if (!["https:", "http:", "ssh:"].includes(parsed.protocol) || parsed.hostname === "") return undefined;
  return `${parsed.host.toLowerCase()}${trimRepo(parsed.pathname)}`;
}

/**
 * Printable ASCII and no space: what a key may hold. A required plugin's entry comes from somebody
 * else's manifest, and its key is printed in reports and pull request comments.
 */
const KEY_SAFE = /^[\x21-\x7e]+$/;

type Parsed =
  | { ok: true; key: string; requested: string; written: unknown; fetchable: Record<string, unknown> }
  | { ok: true; key: string; requested: string; written: unknown; unpinnable: string }
  | { ok: false; reason: string };

function keyFor(identity: string): string {
  const path = identity.includes("#") ? identity.slice(identity.indexOf("#") + 1) : identity;
  const name = path.split("/").filter((part) => part.length > 0).pop() ?? identity;
  return pluginKey(name, `devin:${identity}`);
}

function fromObject(object: Record<string, unknown>, written: unknown): Parsed {
  const type = object["source"];
  if (type === "account-upload") {
    const bundle = str(object["bundleId"]);
    if (bundle === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bundle)) return { ok: false, reason: "is an account-upload source with no bundleId this tool can name" };
    return {
      ok: true,
      key: pluginKey(bundle, "devin:account-upload"),
      requested: "",
      written,
      unpinnable: `is a plugin uploaded to Devin (bundle ${JSON.stringify(bundle)}): Devin holds its files, and no repository anyone can fetch has them, so it cannot be pinned`,
    };
  }
  let identity: string | undefined;
  // What is fetched: the entry as written, but with a GitHub `owner/repo.git` read as `owner/repo`, which is how the URL is built.
  let fetchable = object;
  switch (type) {
    case "github": {
      const repo = str(object["repo"]);
      if (repo === undefined || !GITHUB_REPO.test(repo)) return { ok: false, reason: "has a github source with no owner/repo" };
      identity = trimRepo(repo).toLowerCase();
      fetchable = { ...object, repo: trimRepo(repo) };
      break;
    }
    case "url": {
      const url = str(object["url"]);
      identity = url === undefined ? undefined : urlIdentity(url);
      if (identity === undefined) return { ok: false, reason: `has a url source whose url ${url === undefined ? "is missing" : `${JSON.stringify(url)} is not a git URL`}` };
      break;
    }
    case "git-subdir": {
      const url = str(object["url"]);
      const base = url === undefined ? undefined : GITHUB_REPO.test(url) ? trimRepo(url).toLowerCase() : urlIdentity(url);
      if (base === undefined) return { ok: false, reason: `has a git-subdir source whose url ${url === undefined ? "is missing" : `${JSON.stringify(url)} is not a git URL`}` };
      const path = str(object["path"]);
      const inside = path === undefined ? undefined : insidePath(path);
      if (inside === undefined) return { ok: false, reason: "has a git-subdir source with no path inside the repository" };
      identity = `${base}#${inside}`;
      if (GITHUB_REPO.test(url!)) fetchable = { ...object, url: trimRepo(url!) };
      break;
    }
    default:
      return { ok: false, reason: `has the source type ${JSON.stringify(type)}, which Devin does not document` };
  }
  if (!KEY_SAFE.test(identity)) return { ok: false, reason: `names a source with a space or a character outside printable ASCII, which cannot be part of a key: ${JSON.stringify(identity)}` };
  const key = keyFor(identity);
  const sha = str(object["sha"]);
  const ref = str(object["ref"]);
  if (sha !== undefined && ref !== undefined) {
    return { ok: true, key, requested: `sha ${sha} and ref ${ref}`, written, unpinnable: "sets both sha and ref, which Devin refuses: a sha pins and a ref floats, so they cannot both apply" };
  }
  return { ok: true, key, requested: sha !== undefined ? `sha ${sha}` : ref !== undefined ? `ref ${ref}` : "", written, fetchable };
}

/** One entry of a `requiredPlugins` or `optionalPlugins` list, as Devin's docs define them. */
export function parseDevinEntry(entry: unknown): Parsed {
  if (typeof entry === "string") {
    const text = entry.trim();
    const hash = text.indexOf("#");
    const base = hash < 0 ? text : text.slice(0, hash);
    const path = hash < 0 ? undefined : text.slice(hash + 1);
    const github = GITHUB_REPO.test(base);
    if (!github && !/^(?:https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(base)) {
      return { ok: false, reason: `names ${JSON.stringify(entry)}, which is not a plugin source Devin documents: "owner/repo", a git URL, or an object with a "source"` };
    }
    const object: Record<string, unknown> =
      path !== undefined ? { source: "git-subdir", url: base, path } : github ? { source: "github", repo: base } : { source: "url", url: base };
    return fromObject(object, entry);
  }
  if (!isObject(entry)) return { ok: false, reason: "is neither a string nor an object, so it names no plugin source" };
  return fromObject(entry, entry);
}

/** `the default branch`, `sha 3f2a…`, `ref v2`: what an entry asks for, for a sentence. */
function asking(requested: string): string {
  return requested === "" ? "the default branch" : requested;
}

/** The required plugins a manifest lists, or why they could not be read. */
function requiredOf(manifest: string, text: string | undefined): unknown[] | string {
  if (text === undefined) return `its manifest ${manifest} is not text, so the plugins it requires could not be read`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutBom(text));
  } catch {
    try {
      parsed = parseJsonc(withoutBom(text));
    } catch {
      return `its manifest ${manifest} is not valid JSON, so the plugins it requires could not be read`;
    }
  }
  if (!isObject(parsed)) return `its manifest ${manifest} is not a JSON object, so the plugins it requires could not be read`;
  const required = own(parsed, "requiredPlugins");
  if (required === undefined) return [];
  return Array.isArray(required) ? required : `the requiredPlugins in its manifest ${manifest} is not a list, so the plugins it requires could not be read`;
}

interface Pending {
  entry: unknown;
  /** Where the entry is written: `.devin/config.json`, or `<plugin key> › <manifest>`. */
  place: string;
  /** Its position there, for a problem's message: `requiredPlugins[2]`. */
  label: string;
  depth: number;
}

interface Node {
  key: string;
  places: string[];
  /** Each different thing asked for, and the first place that asked for it. More than one is a pin conflict. */
  asks: Array<{ place: string; requested: string }>;
  whence: LockedPluginWhence;
  outcome?: { sealed: Sealed; gaps: string[] } | { error: unknown };
}

/** Every plugin `.devin/config.json` names, and every plugin those require, pinned or reported. */
export async function captureDevin(fetches: Fetches, options: FetchOptions): Promise<ReaderResult> {
  const result = emptyReaderResult();
  const read = await readSettings(options.projectRoot, DEVIN_CONFIG_FILE);
  if (!read.present) return result;
  if ("reason" in read) {
    result.problems.push({ file: read.file, reason: read.reason });
    return result;
  }
  result.filesRead.push(read.file);
  if (!isObject(read.value)) {
    result.problems.push({ file: read.file, reason: "not a JSON object" });
    return result;
  }

  const queue: Pending[] = [];
  for (const list of DEVIN_LISTS) {
    const value = own(read.value, list);
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      result.problems.push({ file: read.file, reason: `${list} is not a list` });
      continue;
    }
    value.forEach((entry, index) => queue.push({ entry, place: read.file, label: `${list}[${index}]`, depth: 1 }));
  }

  /*
   * Breadth first, one at a time: the config's own entries before anything they require, so the
   * order, and which place is named first, is the same on every run. A plugin is fetched once
   * whatever names it, which is also what ends a cycle: one that requires itself, or two that
   * require each other, are each pinned once, with every place that names them.
   */
  const nodes = new Map<string, Node>();
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const parsed = parseDevinEntry(next.entry);
    if (!parsed.ok) {
      result.problems.push({ file: next.place, reason: `${next.label} ${parsed.reason}` });
      continue;
    }
    const existing = nodes.get(parsed.key);
    if (existing !== undefined) {
      if (!existing.places.includes(next.place)) existing.places.push(next.place);
      if (!existing.asks.some((ask) => ask.requested === parsed.requested)) existing.asks.push({ place: next.place, requested: parsed.requested });
      continue;
    }
    if (nodes.size >= MAX_DEVIN_PLUGINS) {
      result.problems.push({ file: next.place, reason: `brings the plugins Devin would install past ${MAX_DEVIN_PLUGINS}, more than this tool follows; the rest were not read` });
      break;
    }
    const where = whereOf(parsed.written);
    const node: Node = {
      key: parsed.key,
      places: [next.place],
      asks: [{ place: next.place, requested: parsed.requested }],
      whence: { marketplace: SETTINGS, ...(where ? { origin: where } : {}) },
    };
    nodes.set(parsed.key, node);
    if (next.depth > MAX_REQUIRED_DEPTH) {
      node.outcome = { error: new Unpinned(`is required ${next.depth} levels below ${DEVIN_CONFIG_FILE}, deeper than the ${MAX_REQUIRED_DEPTH} levels this tool follows, so it was not fetched`, node.whence) };
      continue;
    }
    if ("unpinnable" in parsed) {
      node.outcome = { error: new Unpinned(parsed.unpinnable, node.whence) };
      continue;
    }
    try {
      const fetched = await fetchSource(parsed.fetchable, NO_MARKETPLACE, fetches, options).catch((error: Error) => {
        throw new Unpinned(error.message, node.whence);
      });
      // `source` is written once every place that names the plugin is known, below.
      const sealed = await sealPlugin({ source: { client: "devin", file: next.place, scope: "project" }, marketplace: { source: SETTINGS }, fetched, manifests: DEVIN_MANIFEST_FILES, whence: node.whence });
      const gaps: string[] = [];
      /*
       * Found whatever its case, as Devin on macOS or Windows opens it (`listedLocator`): found only
       * by its exact name, `.Devin-Plugin/plugin.json` required plugins nothing here pinned.
       */
      const locate = listedLocator(sealed.paths);
      const found = DEVIN_MANIFEST_FILES.map(locate).find((located) => located.found !== "none");
      if (found?.found === "several") gaps.push(`its manifest ${severalInPluginReason(found.paths)}; the plugins it requires could not be read`);
      if (found?.found === "one") {
        const manifest = found.path;
        const required = requiredOf(manifest, own(sealed.texts, manifest));
        if (typeof required === "string") gaps.push(required);
        else {
          const depth = next.depth + 1;
          required.forEach((entry, index) => queue.push({ entry, place: `${node.key} › ${manifest}`, label: `requiredPlugins[${index}]`, depth }));
        }
      }
      node.outcome = { sealed, gaps };
    } catch (error) {
      node.outcome = { error };
    }
  }

  for (const node of nodes.values()) {
    if (node.asks.length > 1) {
      const said = node.asks.map((ask) => `${ask.place} asks for ${asking(ask.requested)}`).join(", and ");
      result.failures.push({
        key: node.key,
        reason: `is asked for in more than one way: ${said}. Devin reports differing pins for one plugin as a conflict, so pinning one would vouch for the other; make them the same`,
        whence: node.whence,
      });
      continue;
    }
    const outcome = node.outcome;
    if (outcome === undefined || "error" in outcome) {
      const failure = failureOf(node.key, outcome?.error ?? new Unpinned("was not read"));
      // Always with where it comes from, so leaving it unpinned can be agreed to, and asked about again when that changes.
      result.failures.push(failure.whence ? failure : { ...failure, whence: node.whence });
      continue;
    }
    const [file, ...alsoIn] = node.places;
    const entry = reseal({ ...outcome.sealed.entry, source: { client: "devin", file: file!, scope: "project", ...(alsoIn.length > 0 ? { alsoIn } : {}) } });
    record(result, node.key, { ...outcome.sealed, entry, gaps: [...outcome.sealed.gaps, ...outcome.gaps] }, ["devin"]);
  }
  return result;
}
