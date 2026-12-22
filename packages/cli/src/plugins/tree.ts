/**
 * A plugin's files as a list of entries, however they were fetched, and the hashes the lock keeps.
 *
 * Every source ends here: a git tree read blob by blob, an npm tarball, a zip, a directory in the
 * repository. Nothing is ever checked out or extracted to disk, so nothing in a plugin can choose
 * where it is written, and nothing in it runs: a hook is a file to hash like any other.
 *
 * A symbolic link is hashed as the text of its target and never followed. One that points outside
 * the plugin is a gap: Claude Code copies what a link inside a marketplace points to, and only the
 * link is pinned. A git submodule is pinned by the commit it points at, and is a gap too, since its
 * files are not fetched.
 */
import { steeringSignals, type SteeringSignal } from "@stanchit/core";
import { pluginFileRole } from "@stanchit/core";
import { posix } from "node:path";
import { hashContent, sha256 } from "../lock/files";
import { folded } from "../lib/case-paths";
import { setOwn } from "../lib/own";

/** More files than a plugin has. Claude Code refuses a `command` plugin directory past 20,000 entries. */
export const MAX_PLUGIN_FILES = 20_000;
/** More than a plugin weighs. Claude Code refuses a `command` plugin directory past 256 MiB. */
export const MAX_PLUGIN_BYTES = 256 * 1024 * 1024;
/** Text past this is not scanned for steering; it is still hashed in full. */
const MAX_SCANNED_BYTES = 1024 * 1024;
/**
 * The most text kept of one JSON file a reader did not ask for by name, such as a file of MCP server
 * definitions a manifest names. Larger than any of them; one past it is hashed as ever and said not
 * to be read.
 */
export const MAX_KEPT_TEXT_BYTES = 1024 * 1024;
/**
 * The most JSON text kept, over a whole plugin, beyond the files a reader asked for by name. A
 * manifest can name any JSON file in the plugin as its servers' definitions, and the manifest is
 * not read until it is reached, so JSON files are kept as they pass, up to this.
 */
export const MAX_KEPT_JSON_BYTES = 16 * 1024 * 1024;

export type TreeEntry =
  | { path: string; kind: "file"; size: number; read: () => Promise<Buffer> }
  | { path: string; kind: "symlink"; target: string }
  | { path: string; kind: "submodule"; commit: string };

/** Something about the plugin that the pin does not cover, said as a sentence. Reported, never failed. */
export type Gap = string;

export interface HashedTree {
  files: Record<string, string>;
  /** Steering signals in files that reach the model, by path. */
  signals: Record<string, SteeringSignal[]>;
  gaps: Gap[];
  /**
   * The text of the files a reader needs, exactly as hashed: each one asked for by name, and every
   * other JSON file up to `MAX_KEPT_TEXT_BYTES` each and `MAX_KEPT_JSON_BYTES` in all.
   */
  texts: Record<string, string>;
  /** JSON files whose text was not kept because of those bounds. */
  textsNotKept: string[];
}

export class TreeError extends Error {}

/**
 * A path inside the plugin, normalized, or nothing when it is not one: absolute, `..` anywhere, a
 * backslash, an empty segment or a NUL. The sources this reads cannot write anywhere, but a path
 * like that is still not a name a client would load, and printing it would mislead.
 */
export function insidePath(path: string): string | undefined {
  if (path.length === 0 || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return undefined;
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return undefined;
  return parts.join("/");
}

/** Where a link at `path` pointing at `target` lands, relative to the plugin root, or nothing when it leaves the plugin. */
export function linkLands(path: string, target: string): string | undefined {
  if (target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) return undefined;
  const joined = posix.normalize(posix.join(posix.dirname(path), target.replace(/\\/g, "/")));
  return joined === ".." || joined.startsWith("../") ? undefined : joined;
}

const LINK_MARK = "symlink ";
const SUBMODULE_MARK = "submodule ";

/**
 * Hashes every entry. The caller decides which entries are the plugin's and gives their paths
 * relative to its root.
 *
 * A link hashes as its target's text with a mark in front, and a submodule as its commit: a file
 * whose text happens to be `../shared/SKILL.md` must not hash the same as a link to that file,
 * since a client reads the one and follows the other.
 */
export async function hashTree(entries: readonly TreeEntry[], wanted: readonly string[] = []): Promise<HashedTree> {
  if (entries.length > MAX_PLUGIN_FILES) throw new TreeError(`has more than ${MAX_PLUGIN_FILES} files`);
  const files: Record<string, string> = {};
  const signals: Record<string, SteeringSignal[]> = {};
  const texts: Record<string, string> = {};
  const textsNotKept: string[] = [];
  const gaps: Gap[] = [];
  let total = 0;
  let keptJson = 0;
  // Whatever its case, as a reader finds it (`listedLocator`): `.Claude-Plugin/plugin.json` is the manifest asked for.
  const asked = new Set(wanted.map(folded));

  for (const entry of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const path = insidePath(entry.path);
    if (path === undefined) throw new TreeError(`has an entry whose path leaves the plugin: ${JSON.stringify(entry.path)}`);
    if (Object.hasOwn(files, path)) throw new TreeError(`has two entries named ${JSON.stringify(path)}`);
    switch (entry.kind) {
      case "symlink": {
        setOwn(files, path, sha256(Buffer.from(`${LINK_MARK}${entry.target}`, "utf8")));
        if (linkLands(path, entry.target) === undefined) {
          gaps.push(`${path} is a symbolic link to ${entry.target}, outside the plugin; only the link is pinned, not what a client copies from where it points`);
        }
        break;
      }
      case "submodule": {
        setOwn(files, path, sha256(Buffer.from(`${SUBMODULE_MARK}${entry.commit}`, "utf8")));
        gaps.push(`${path} is a git submodule; it is pinned by the commit it points at (${entry.commit.slice(0, 12)}), and its files are not fetched or read`);
        break;
      }
      case "file": {
        total += entry.size;
        if (total > MAX_PLUGIN_BYTES) throw new TreeError(`is larger than ${Math.round(MAX_PLUGIN_BYTES / (1024 * 1024))} MB`);
        const bytes = await entry.read();
        setOwn(files, path, hashContent(bytes, path));
        const text = bytes.includes(0) ? undefined : bytes;
        /*
         * The bytes just hashed, so what a reader parses is exactly what the pin holds: read again,
         * a file in a directory could have changed in between.
         */
        const named = asked.has(folded(path));
        const json = path.toLowerCase().endsWith(".json");
        if (text !== undefined && (named || json)) {
          // A file asked for by name (a manifest) is kept whatever its size, as it always was.
          const fits = named || (text.length <= MAX_KEPT_TEXT_BYTES && keptJson + text.length <= MAX_KEPT_JSON_BYTES);
          if (fits) {
            setOwn(texts, path, text.toString("utf8"));
            if (!named) keptJson += text.length;
          } else textsNotKept.push(path);
        }
        // What reaches the model is read for passages addressed to it; a signal, never a verdict.
        if (text !== undefined && pluginFileRole(path) === "context") {
          const found = steeringSignals(text.subarray(0, MAX_SCANNED_BYTES).toString("utf8"), path);
          if (found.length > 0) setOwn(signals, path, found);
        }
        break;
      }
    }
  }
  return { files, signals, gaps, texts, textsNotKept };
}

/**
 * The entries under `root` (a `/`-separated directory, or "" for all of them), with `root/` taken
 * off their paths. Empty when nothing is there.
 */
export function under<T extends { path: string }>(entries: readonly T[], root: string): T[] {
  if (root === "" || root === ".") return [...entries];
  const prefix = `${root.replace(/\/+$/, "")}/`;
  return entries.filter((entry) => entry.path.startsWith(prefix)).map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }));
}
