/**
 * Finding a file the repository commits the way a client on macOS or Windows opens it.
 *
 * Those clients run on filesystems that ignore case by default (APFS, NTFS), so one that opens
 * `.cursor/mcp.json` there is given `.Cursor/mcp.json`. CI usually runs on Linux, where case
 * matters. Each part of the path is matched here against its folder's own listing, ignoring case,
 * so that every filesystem gives the same answer:
 * - one match is the file, under its name as committed. On Linux no client loads it under that
 *   name, so reading it pins more than a Linux client needs and never less;
 * - two or more, which only a filesystem where case matters can hold, are a problem to report: a
 *   checkout on macOS or Windows keeps one of them, and which one is not the repository's to say.
 *
 * Only for files in the repository, and for a plugin's files (`listedLocator`), which a client
 * reads from its own copy on its own filesystem. A file in a person's home directory is opened by
 * their client on the same filesystem this reads it on, so it is read as written.
 */
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export type Located =
  /** Nothing matches: the path as written, for saying where was looked. */
  | { found: "none"; path: string }
  /** One file or folder matches: its absolute path, with each name as it is on disk. */
  | { found: "one"; path: string }
  /** More than one does, each as on disk, sorted. */
  | { found: "several"; paths: string[] };

/** A name as a case-insensitive filesystem compares it, near enough: composed, and case folded both ways. */
export function folded(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase();
}

/**
 * A lookup that lists each folder once, for one run. `relativePath` is `/`-separated, from `root`;
 * `..` is followed as written, and a folder that cannot be listed (other than for not being there)
 * is passed through as written, so that reading the path says what is wrong with it.
 */
export function caseLocator(): (root: string, relativePath: string) => Promise<Located> {
  const listings = new Map<string, Promise<string[] | "absent" | "unlisted">>();
  const list = (dir: string) => {
    let pending = listings.get(dir);
    if (pending === undefined) {
      pending = readdir(dir).then(
        (names) => names,
        (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? "absent" : "unlisted"),
      );
      listings.set(dir, pending);
    }
    return pending;
  };
  return async (root, relativePath) => {
    const parts = relativePath.split("/").filter((part) => part !== "" && part !== ".");
    let reached = [root];
    for (const part of parts) {
      const next: string[] = [];
      for (const dir of reached) {
        if (part === "..") {
          next.push(join(dir, part));
          continue;
        }
        const names = await list(dir);
        if (names === "absent") continue;
        if (names === "unlisted") {
          next.push(join(dir, part));
          continue;
        }
        const wanted = folded(part);
        for (const name of names) if (folded(name) === wanted) next.push(join(dir, name));
      }
      reached = next;
      if (reached.length === 0) return { found: "none", path: join(root, ...parts) };
    }
    if (reached.length === 1) return { found: "one", path: reached[0]! };
    return { found: "several", paths: [...reached].sort() };
  };
}

/**
 * The same lookup over paths already listed rather than on disk: a plugin's files, which are read
 * out of a git tree, an npm tarball or an archive and never written anywhere here. A client on
 * macOS or Windows opens them from its own copy, where `.MCP.json` is the `.mcp.json` it asked for
 * and `.Claude-Plugin/` the folder it looked in, so every part of the path is compared folded. A
 * path found is the one listed, relative as the list holds it. The list is folded once.
 */
export function listedLocator(paths: Iterable<string>): (relativePath: string) => Located {
  const byFolded = new Map<string, string[]>();
  for (const path of paths) {
    const key = folded(path);
    const found = byFolded.get(key);
    if (found === undefined) byFolded.set(key, [path]);
    else found.push(path);
  }
  return (relativePath) => {
    const found = byFolded.get(folded(relativePath));
    if (found === undefined) return { found: "none", path: relativePath };
    if (found.length === 1) return { found: "one", path: found[0]! };
    return { found: "several", paths: [...found].sort() };
  };
}

/** One lookup, for a caller that makes only one. */
export function locateIgnoringCase(root: string, relativePath: string): Promise<Located> {
  return caseLocator()(root, relativePath);
}

/** `"a" and "b"`, or `"a", "b" and "c"`, each quoted. */
function quotedList(paths: readonly string[]): string {
  const names = paths.map((path) => JSON.stringify(path));
  return names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The end of a sentence about a path that matches several committed names, each from `root`. */
export function severalReason(paths: readonly string[], root: string): string {
  const listed = quotedList(paths.map((path) => relative(root, path).split(sep).join("/")));
  return `is ${listed} in this checkout, names that differ only in case. A checkout on macOS or Windows keeps one of them, and which one is not up to the repository, so none of them is read; keep one`;
}

/** The same, of a path that several of a plugin's files claim (`listedLocator`). */
export function severalInPluginReason(paths: readonly string[]): string {
  return `is ${quotedList(paths)} in the plugin, names that differ only in case. A client on macOS or Windows is given one of them, and which one is not up to the plugin, so none of them was read`;
}
