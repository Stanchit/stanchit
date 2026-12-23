/**
 * Who owns `mcp.lock`, as the repository's `CODEOWNERS` says: what `push` sends, so a control plane
 * can send a change in this project to the team that answers for it.
 *
 * Read the way GitHub and GitLab read the file, closely enough to name the same owners for one path:
 * - the first of `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` and `.gitlab/CODEOWNERS`;
 * - `#` starts a comment, and `\#` is a literal `#`;
 * - a pattern is gitignore's: `*` and `?` stay inside a folder, `**` crosses them, a leading or inner
 *   `/` anchors it to the repository's root, a bare name matches at any depth, and a pattern that
 *   names a folder covers everything in it (a trailing `/` matches only a folder);
 * - the last line that matches decides, and a line with no owners leaves the path with none;
 * - GitLab's `[Section]` headers: the last match in each section, the sections' owners together, and
 *   a section's default owners for its lines that name none.
 *
 * Owners are kept as written (`@org/team`, `@user`, an address), in order, without duplicates. The
 * control plane decides which of its teams each one is. Nothing here runs git or anything else: the
 * file is read as text, and its patterns are matched by a small glob matcher rather than turned into
 * regular expressions, since a repository writes them.
 */
import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { repositoryRoot } from "./origin";

/** GitHub's order, then GitLab's own folder. A repository with several uses the first. */
export const CODEOWNERS_FILES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS", ".gitlab/CODEOWNERS"] as const;

/** GitHub ignores a file larger than this. */
const MAX_FILE_BYTES = 3 * 1024 * 1024;
/** What a control plane takes: enough owners for any real line, each no longer than an address. */
export const MAX_OWNERS = 50;
export const MAX_OWNER_LENGTH = 200;

export interface LockOwners {
  /** The `CODEOWNERS` file, from the repository's root. */
  file: string;
  /** The lock's path, from the repository's root, as the file's patterns are matched against it. */
  path: string;
  /** The owners the file names for that path, in order. Empty when no line matches, or the last one names nobody. */
  owners: string[];
}

/**
 * The owners of the lock at `lockPath`, or nothing when there is no repository or no `CODEOWNERS`
 * file, or the lock is outside the repository.
 */
export function lockOwners(projectRoot: string, lockPath: string): LockOwners | undefined {
  const root = repositoryRoot(projectRoot);
  if (root === undefined) return undefined;
  const path = relative(root, resolve(projectRoot, lockPath)).split(sep).join("/");
  if (path === "" || path.startsWith("../") || path === "..") return undefined;
  for (const file of CODEOWNERS_FILES) {
    const text = readSmall(join(root, file));
    if (text !== undefined) return { file, path, owners: ownersFor(text, path) };
  }
  return undefined;
}

function readSmall(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

interface Rule {
  pattern: string;
  owners: string[];
}

interface Section {
  defaults: string[];
  rules: Rule[];
}

/** The owners `text`, a `CODEOWNERS` file, names for `path`. */
export function ownersFor(text: string, path: string): string[] {
  const sections: Section[] = [{ defaults: [], rules: [] }];
  for (const raw of text.split(/\r?\n/)) {
    const line = withoutComment(raw).trim();
    if (line === "") continue;
    const header = sectionHeader(line);
    if (header) {
      sections.push({ defaults: header, rules: [] });
      continue;
    }
    const [pattern, ...rest] = splitLine(line);
    if (pattern === undefined) continue;
    const section = sections[sections.length - 1] as Section;
    const owners = rest.filter(isOwner);
    section.rules.push({ pattern, owners: owners.length > 0 || sections.length === 1 ? owners : section.defaults });
  }
  const found: string[] = [];
  for (const section of sections) {
    let last: Rule | undefined;
    for (const rule of section.rules) if (matches(rule.pattern, path)) last = rule;
    for (const owner of last?.owners ?? []) if (!found.includes(owner)) found.push(owner);
  }
  return found.filter((owner) => owner.length <= MAX_OWNER_LENGTH).slice(0, MAX_OWNERS);
}

/** The line before an unescaped `#`, with `\#` read as `#`. */
function withoutComment(line: string): string {
  let out = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] as string;
    if (character === "\\" && line[index + 1] === "#") {
      out += "#";
      index += 1;
    } else if (character === "#") {
      break;
    } else {
      out += character;
    }
  }
  return out;
}

/** A GitLab section header's default owners, or nothing when the line is not one: `[Name]`, `^[Name][2] @owner`. */
function sectionHeader(line: string): string[] | undefined {
  const optional = line.startsWith("^");
  const body = optional ? line.slice(1) : line;
  if (!body.startsWith("[")) return undefined;
  const close = body.indexOf("]");
  if (close <= 1) return undefined;
  let rest = body.slice(close + 1);
  // An approval count, `[2]`, after the name.
  if (rest.startsWith("[")) {
    const count = rest.indexOf("]");
    if (count === -1) return undefined;
    rest = rest.slice(count + 1);
  }
  return rest.split(/\s+/).filter(isOwner);
}

/** The pattern and the words after it. A `\ ` in a pattern is a space, as GitHub reads it. */
function splitLine(line: string): string[] {
  const words: string[] = [];
  let word = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] as string;
    if (character === "\\" && line[index + 1] === " " && words.length === 0) {
      word += " ";
      index += 1;
    } else if (/\s/.test(character)) {
      if (word !== "") words.push(word);
      word = "";
    } else {
      word += character;
    }
  }
  if (word !== "") words.push(word);
  return words;
}

/** `@user`, `@org/team`, `@group/subgroup` (GitLab nests groups), or an address. */
function isOwner(word: string): boolean {
  return /^@[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*$/.test(word) || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(word);
}

/** Whether a `CODEOWNERS` pattern covers `path`, a file's path from the repository's root. */
export function matches(pattern: string, path: string): boolean {
  if (pattern === "" || pattern.startsWith("!")) return false;
  const folderOnly = pattern.endsWith("/");
  let body = folderOnly ? pattern.slice(0, -1) : pattern;
  const anchored = body.startsWith("/") || body.includes("/");
  body = body.replace(/^\/+/, "");
  if (body === "") return folderOnly || pattern === "/";
  const parts = path.split("/");
  // The file itself, and each folder it is in: a pattern naming a folder covers what is inside it.
  const candidates = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  /*
   * Except one ending in a lone `*`: GitHub documents `docs/*` as owning `docs/getting-started.md`
   * and not `docs/build-app/troubleshooting.md`, where gitignore would take the folder and all in it.
   */
  const lastStar = /(?:^|[^*])\*$/.test(body);
  const covered = folderOnly ? candidates.slice(0, -1) : lastStar ? candidates.slice(-1) : candidates;
  const forms = anchored ? [body] : [body, `**/${body}`];
  return covered.some((candidate) => forms.some((form) => glob(form, candidate)));
}

/**
 * gitignore's globs over one path: `**` matches anything, `*` and `?` anything but `/`, and `**`
 * followed by `/` also matches no folder at all. Dynamic programming over the two strings, so the
 * time is their lengths multiplied, whatever the pattern.
 */
export function glob(pattern: string, text: string): boolean {
  const tokens: Array<"**/" | "**" | "*" | "?" | string> = [];
  for (let index = 0; index < pattern.length; ) {
    if (pattern.startsWith("**/", index)) {
      tokens.push("**/");
      index += 3;
    } else if (pattern.startsWith("**", index)) {
      tokens.push("**");
      index += 2;
    } else {
      tokens.push(pattern[index] as string);
      index += 1;
    }
  }
  // reachable[j]: the tokens so far can match text[0..j).
  let reachable = new Array<boolean>(text.length + 1).fill(false);
  reachable[0] = true;
  for (const token of tokens) {
    const next = new Array<boolean>(text.length + 1).fill(false);
    if (token === "**") {
      let any = false;
      for (let j = 0; j <= text.length; j += 1) {
        any = any || (reachable[j] as boolean);
        next[j] = any;
      }
    } else if (token === "**/") {
      // Nothing at all, or anything that ends at a `/`.
      let any = false;
      for (let j = 0; j <= text.length; j += 1) {
        if (reachable[j]) next[j] = true;
        if (j > 0 && text[j - 1] === "/" && any) next[j] = true;
        any = any || (reachable[j] as boolean);
      }
    } else if (token === "*") {
      for (let j = 0; j <= text.length; j += 1) {
        if (reachable[j]) next[j] = true;
        else if (j > 0 && next[j - 1] && text[j - 1] !== "/") next[j] = true;
      }
    } else {
      for (let j = 1; j <= text.length; j += 1) {
        const character = text[j - 1] as string;
        if (reachable[j - 1] && (token === "?" ? character !== "/" : token === character)) next[j] = true;
      }
    }
    reachable = next;
  }
  return reachable[text.length] === true;
}
