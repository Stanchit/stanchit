/**
 * Finding a file the repository commits the way a client on macOS or Windows opens it, among
 * paths already listed: a repository's files as a code host lists them, or a plugin's.
 *
 * Those clients run on filesystems that ignore case by default (APFS, NTFS), so one that opens
 * `.cursor/mcp.json` there is given `.Cursor/mcp.json`. CI usually runs on Linux, where case
 * matters. Every part of a path is compared here ignoring case, so that every filesystem gives the
 * same answer:
 * - one match is the file, under its name as committed. On Linux no client loads it under that
 *   name, so reading it pins more than a Linux client needs and never less;
 * - two or more, which only a filesystem where case matters can hold, are a problem to report: a
 *   checkout on macOS or Windows keeps one of them, and which one is not the repository's to say.
 *
 * The CLI makes the same lookup on disk (its `lib/case-paths.ts`), one folder listing at a time.
 */

export type Located =
  /** Nothing matches: the path as written, for saying where was looked. */
  | { found: "none"; path: string }
  /** One file or folder matches: its path, with each name as it is on disk or in the listing. */
  | { found: "one"; path: string }
  /** More than one does, each as on disk or in the listing, sorted. */
  | { found: "several"; paths: string[] };

/** A name as a case-insensitive filesystem compares it, near enough: composed, and case folded both ways. */
export function folded(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase();
}

/**
 * The lookup over paths already listed rather than on disk: a plugin's files, which are read out
 * of a git tree, an npm tarball or an archive and never written anywhere, or a repository's, as a
 * code host lists them. A client on macOS or Windows opens them from its own copy, where `.MCP.json`
 * is the `.mcp.json` it asked for and `.Claude-Plugin/` the folder it looked in, so every part of
 * the path is compared folded. A path found is the one listed, relative as the list holds it. The
 * list is folded once.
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

/** `"a" and "b"`, or `"a", "b" and "c"`, each quoted. */
function quotedList(paths: readonly string[]): string {
  const names = paths.map((path) => JSON.stringify(path));
  return names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The end of a sentence about a path that matches several committed names, each given as a
 * `/`-separated path from the repository's root.
 */
export function severalNamesReason(paths: readonly string[]): string {
  return `is ${quotedList(paths)} in this checkout, names that differ only in case. A checkout on macOS or Windows keeps one of them, and which one is not up to the repository, so none of them is read; keep one`;
}

/** The same, of a path that several of a plugin's files claim (`listedLocator`). */
export function severalInPluginReason(paths: readonly string[]): string {
  return `is ${quotedList(paths)} in the plugin, names that differ only in case. A client on macOS or Windows is given one of them, and which one is not up to the plugin, so none of them was read`;
}
