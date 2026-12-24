/**
 * Reading and writing `mcp.lock`.
 *
 * The on-disk layout is chosen for the reviewer, not the parser. Structural keys come out in a
 * declared order that reads top-down -- what the server is, then what it can do -- while
 * free-form subtrees (JSON Schemas, capabilities, `_meta`) are sorted, because they have no
 * meaningful order and sorting is what keeps a server's reserialization from showing up as a
 * diff. Hashing is unaffected: digests are computed over RFC 8785 canonical form, which sorts
 * everything. See docs/lockfile.md §2.
 */
import { reseal } from "@stanchit/core";
import { randomUUID } from "node:crypto";
import { lstat, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { jsonReason } from "../config/jsonc";
import { LEAVES_PROJECT, readProjectFile, readRegularFile } from "./files";
import { lockfileSchema } from "./schema";
import type { LockedSubject, Lockfile } from "./types";
import { isPluginServerKey, LOCKFILE_VERSION, LOCKFILE_VERSION_WITH_PLUGINS, lockfileVersionFor, READABLE_LOCKFILE_VERSIONS } from "./types";

export const DEFAULT_LOCK_FILENAME = "mcp.lock";

/** Declared key order per structural node. Anything not listed here is sorted. */
const KEY_ORDER = {
  root: ["lockfileVersion", "generatedBy", "policy", "subjects", "unaudited"],
  policy: ["ignoreMetaPrefixes", "allowUnreachable", "allowPartial", "deniedCapabilities"],
  server: ["kind", "source", "transport", "sandbox", "protocol", "serverInfo", "capabilities", "instructions", "tools", "resources", "resourceTemplates", "prompts", "digest"],
  // What the plugin is and where it came from, then its files; `files` itself is sorted by path.
  plugin: ["kind", "source", "marketplace", "origin", "version", "files", "digest"],
  marketplace: ["source", "commit"],
  marketplaceSource: ["source", "repo", "url", "ref", "path", "sparsePaths", "headerKeys", "builtIn"],
  origin: ["type", "repo", "url", "package", "path", "requested", "commit", "version", "integrity", "sha256"],
  source: ["client", "file", "scope", "alsoIn", "plugin"],
  transport: ["type", "command", "args", "envKeys", "cwd", "url", "headerKeys"],
  protocol: ["era", "version", "supportedVersions"],
  serverInfo: ["name", "title", "version", "description", "websiteUrl", "icons"],
  tool: ["name", "title", "description", "inputSchema", "outputSchema", "annotations", "behavior", "headerParams", "icons", "execution", "meta", "digest"],
  resource: ["uri", "name", "title", "description", "mimeType", "annotations", "icons", "meta", "digest"],
  resourceTemplate: ["uriTemplate", "name", "title", "description", "mimeType", "annotations", "icons", "meta", "digest"],
  prompt: ["name", "title", "description", "arguments", "icons", "meta", "digest"],
  promptArgument: ["name", "title", "description", "required"],
  icon: ["src", "mimeType", "sizes", "theme"],
} as const satisfies Record<string, readonly string[]>;

type NodeKind = keyof typeof KEY_ORDER;

/** Per-key recursion: which declared order (if any) a child node should be printed with. */
const CHILD_KIND: Partial<Record<string, NodeKind>> = {
  policy: "policy",
  marketplace: "marketplace",
  origin: "origin",
  source: "source",
  transport: "transport",
  protocol: "protocol",
  serverInfo: "serverInfo",
  tools: "tool",
  resources: "resource",
  resourceTemplates: "resourceTemplate",
  prompts: "prompt",
  arguments: "promptArgument",
  icons: "icon",
};

const INDENT = "  ";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function printScalar(value: unknown): string {
  return JSON.stringify(value);
}

/*
 * Own properties only. These tables are looked up by keys a server chose: `CHILD_KIND["constructor"]`
 * on a plain object is the inherited Object constructor, so a schema property named `constructor`
 * (or `toString`, or `__proto__`) crashed writing the lock.
 */
const childKind = (key: string): NodeKind | undefined => (Object.hasOwn(CHILD_KIND, key) ? CHILD_KIND[key] : undefined);

/** `source` names where a subject was configured, except inside a plugin's `marketplace`, where it is the marketplace's own source. */
const childKindIn = (parent: NodeKind | undefined, key: string): NodeKind | undefined =>
  parent === "marketplace" && key === "source" ? "marketplaceSource" : childKind(key);

function printObject(value: Record<string, unknown>, kind: NodeKind | undefined, depth: number): string {
  const declared: readonly string[] = kind && Object.hasOwn(KEY_ORDER, kind) ? KEY_ORDER[kind] : [];
  const present = Object.keys(value).filter((key) => value[key] !== undefined);
  const ordered = kind
    ? [...declared.filter((key) => present.includes(key)), ...present.filter((key) => !declared.includes(key)).sort()]
    : present.sort();

  if (ordered.length === 0) return "{}";

  const pad = INDENT.repeat(depth + 1);
  const body = ordered
    .map((key) => `${pad}${JSON.stringify(key)}: ${printNode(value[key], childKindIn(kind, key), depth + 1)}`)
    .join(",\n");
  return `{\n${body}\n${INDENT.repeat(depth)}}`;
}

function printArray(value: unknown[], kind: NodeKind | undefined, depth: number): string {
  if (value.length === 0) return "[]";
  // Arrays of scalars stay on one line; they are short and a column of strings reads worse.
  if (value.every((entry) => !isPlainObject(entry) && !Array.isArray(entry))) {
    return `[${value.map(printScalar).join(", ")}]`;
  }
  const pad = INDENT.repeat(depth + 1);
  const body = value.map((entry) => `${pad}${printNode(entry, kind, depth + 1)}`).join(",\n");
  return `[\n${body}\n${INDENT.repeat(depth)}]`;
}

function printNode(value: unknown, kind: NodeKind | undefined, depth: number): string {
  if (Array.isArray(value)) return printArray(value, kind, depth);
  if (isPlainObject(value)) return printObject(value, kind, depth);
  return printScalar(value);
}

/**
 * The lock as it is written. `lockfileVersion` comes from what the lock holds, not from the caller:
 * 5 when it holds a server measured in a sandbox, 4 when it holds a server a plugin brings, 3 when it
 * pins a plugin and 2 otherwise (see `LOCKFILE_VERSION_WITH_PLUGINS`,
 * `LOCKFILE_VERSION_WITH_PLUGIN_SERVERS` and `LOCKFILE_VERSION_WITH_SANDBOX`), so no path that writes
 * a lock can write any of them under a version an older CLI would try to read.
 */
export function serializeLockfile(lock: Lockfile): string {
  const root: Record<string, unknown> = {
    lockfileVersion: lockfileVersionFor(lock.subjects, lock.unaudited),
    generatedBy: lock.generatedBy,
    policy: lock.policy,
    // Names sorted so that adding one produces a localized diff.
    subjects: Object.fromEntries(
      Object.keys(lock.subjects)
        .sort()
        .map((name) => [name, lock.subjects[name]]),
    ),
    unaudited:
      lock.unaudited && Object.keys(lock.unaudited).length > 0
        ? Object.fromEntries(
            Object.keys(lock.unaudited)
              .sort()
              .map((name) => [name, lock.unaudited![name]]),
          )
        : undefined,
  };

  // `subjects` is a map of arbitrary names, so its children are printed as nodes by hand.
  const pad = INDENT;
  const parts: string[] = [];
  for (const key of KEY_ORDER.root) {
    const value = root[key];
    if (value === undefined) continue;
    if (key === "subjects") {
      const names = Object.keys(value as Record<string, unknown>);
      const body =
        names.length === 0
          ? "{}"
          : `{\n${names
              .map((name) => {
                const subject = (value as Record<string, unknown>)[name];
                const kind = isPlainObject(subject) && subject["kind"] === "plugin" ? "plugin" : "server";
                return `${INDENT.repeat(2)}${JSON.stringify(name)}: ${printNode(subject, kind, 2)}`;
              })
              .join(",\n")}\n${pad}}`;
      parts.push(`${pad}${JSON.stringify(key)}: ${body}`);
      continue;
    }
    parts.push(`${pad}${JSON.stringify(key)}: ${printNode(value, childKind(key), 1)}`);
  }
  return `{\n${parts.join(",\n")}\n}\n`;
}

/**
 * Version 1 to version 2: `servers` became `subjects`, and each entry says what it is.
 *
 * Upgraded rather than refused, because the change is to the shape of the file and not to
 * anything it asserts. `kind` is outside every digest (`reseal.ts` covers an explicit field
 * list), so an upgraded lock reseals to exactly the digests it already carried. Nobody sees
 * drift that is really a rename, which is the whole reason this is safe to do silently.
 *
 * A caller that writes the lock back gets version 2 on disk. One that only reads it leaves the
 * file alone, so upgrading is not something a `check` run does behind anybody's back.
 */
function upgradeFromV1(raw: Record<string, unknown>): Record<string, unknown> {
  const servers = isPlainObject(raw["servers"]) ? (raw["servers"] as Record<string, unknown>) : {};
  const subjects = Object.fromEntries(
    Object.entries(servers).map(([name, entry]) => [name, isPlainObject(entry) ? { kind: "mcp-server", ...entry } : entry]),
  );
  const { servers: _dropped, ...rest } = raw;
  return { ...rest, lockfileVersion: LOCKFILE_VERSION, subjects };
}

export class LockfileError extends Error {}

/**
 * The first key that appears twice in one object, and the line it is on, or nothing. The text is
 * already known to be valid JSON.
 *
 * `JSON.parse` keeps the last of two members with the same name, and a reviewer reads the first.
 * A pull request that left the approved `"description"` line alone and added a second, escaped
 * beyond reading, after the digest got the poisoned text into the comparison while the diff showed
 * one added line of `\u0052\u0065...`. Keys are compared decoded, as the parser compares them, so
 * `"descr\u0069ption"` is the same key as `"description"`.
 */
export function duplicateKey(text: string): { key: string; line: number } | undefined {
  // One entry per open object (its keys so far) or array (null).
  const open: Array<Set<string> | null> = [];
  let expectingKey = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const keys = open[open.length - 1];
      if (expectingKey && keys) {
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (keys.has(key)) return { key, line: text.slice(0, index).split("\n").length };
        keys.add(key);
        expectingKey = false;
      }
      index = end;
    } else if (character === "{") {
      open.push(new Set());
      expectingKey = true;
    } else if (character === "[") {
      open.push(null);
      expectingKey = false;
    } else if (character === "}" || character === "]") {
      open.pop();
      expectingKey = false;
    } else if (character === ",") {
      expectingKey = open[open.length - 1] != null;
    }
  }
  return undefined;
}

/**
 * `understands` is the versions this build reads. Only tests pass it: a build that reads 2 alone is
 * what 0.20.1 is, and the message it gives a version 3 lock is the one users of it will see.
 */
export function parseLockfile(text: string, path: string, understands: readonly number[] = READABLE_LOCKFILE_VERSIONS): Lockfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    // By line and column, never quoting the file, whose text is not the report's to print.
    throw new LockfileError(`${path} is not valid JSON: ${jsonReason(error, text)}`);
  }
  const duplicate = duplicateKey(text);
  if (duplicate) {
    throw new LockfileError(
      `${path} has the key ${JSON.stringify(duplicate.key)} twice in one object (line ${duplicate.line}). A reader sees the first and the comparison ` +
        `would use the second, so the lock that was reviewed may not be the lock that is enforced. Restore it from version control.`,
    );
  }

  const version = isPlainObject(raw) ? raw["lockfileVersion"] : undefined;
  if (version === 1) raw = upgradeFromV1(raw as Record<string, unknown>);
  else if (typeof version === "number" && !understands.includes(version)) {
    /*
     * The message an older build prints for a lock that pins plugins, which is why a lock that pins
     * one is written as version 3: CLIs up to 0.20.1 say exactly this, and an upgrade is the answer.
     * CLIs 0.21.0 to 0.23.0 say it of version 4, a lock holding a server a plugin brings, and 0.24
     * and 0.25 of version 5, a lock holding a server measured in a sandbox.
     */
    const listed = understands.length > 1 ? `${understands.slice(0, -1).join(", ")} and ${understands[understands.length - 1]}` : understands.join("");
    throw new LockfileError(`${path} is lockfileVersion ${version}; this build understands ${listed}. Upgrade stanchit rather than letting it guess.`);
  }

  const parsed = lockfileSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first && first.path.length > 0 ? ` at ${first.path.join(".")}` : "";
    throw new LockfileError(`${path} is not a valid lockfile${where}: ${first?.message ?? "unknown error"}`);
  }
  return parsed.data as Lockfile;
}

/**
 * Every digest in a lockfile read from disk is recomputed from the content beside it.
 *
 * The diff engine short-circuits on the subject digest, which is right only when the lockfile and
 * the reading came from the same process. A lockfile has not: it is read from a repository, after
 * git, merges and hands. Taking its digest at face value meant any edit to a locked surface that
 * left the digest alone compared as clean, forever -- `check` reported "1 server(s) match" for a
 * lock whose `browser_navigate` description had been rewritten to read ~/.aws/credentials, and
 * went on reporting it with the digest zeroed out, because the digest it trusted was the one in
 * the file.
 *
 * The control plane already reseals on ingest for exactly this reason and says so in `reseal.ts`.
 * The collector is in the same position with respect to its own lockfile, so it does the same.
 *
 * And a digest that does not match is refused, not replaced. Resealing quietly threw the stored
 * digests away, so they caught nothing: an edit that left them alone was compared as whatever it
 * now said, and the lock became the edit. An honest lock reseals to precisely the digests it
 * arrived with, so one that does not was edited by hand or merged badly, and the file cannot be
 * the record of what somebody approved. docs/lockfile.md §1 promised this; now it holds.
 */
export async function readLockfile(path: string, options: { projectRoot?: string } = {}): Promise<Lockfile> {
  const text = await readLockText(path, options.projectRoot);
  if (typeof text !== "string") {
    if (text.problem === "does not exist") throw new LockfileError(`no lockfile at ${path}. Run \`stanchit init\` first.`);
    if (text.problem === LEAVES_PROJECT) throw new LockfileError(`${path} ${LEAVES_PROJECT}. Restore the lock from version control.`);
    throw new LockfileError(`could not read ${path}: it ${text.problem}`);
  }
  return lockfileFromText(text, path);
}

/** `readLockfile` on text already read: parsed, every digest recomputed, and a stale one refused. `path` only names it in errors. */
export function lockfileFromText(text: string, path: string): Lockfile {
  const lock = parseLockfile(text, path);
  const subjects: Record<string, LockedSubject> = {};
  for (const [name, subject] of Object.entries(lock.subjects)) {
    const sealed = reseal(subject);
    const stale = staleDigest(subject, sealed);
    if (stale) {
      throw new LockfileError(
        `${path}: the digest stored for ${JSON.stringify(name)}${stale === "server" ? "" : ` › ${stale}`} does not match what is written beside it. ` +
          `The lock was edited by hand or merged badly, so it is not a record of what was approved. Restore it from version control, ` +
          `or pin again with \`stanchit init --force\` once you have checked the servers.`,
      );
    }
    setOwnSubject(subjects, name, sealed);
  }
  return { ...lock, subjects };
}

/** Larger than any lock: one plugin at its 20,000-file limit pins about 2 MB of paths and hashes. */
export const MAX_LOCK_BYTES = 64 * 1024 * 1024;

/**
 * The lock's text, read only if it is a regular file within `MAX_LOCK_BYTES`, so that a FIFO, a
 * device or a huge file in its place is an error rather than a wait or a crash. Within
 * `projectRoot` (the folder the lock is in, when none is given), a symbolic link that leads out of
 * it is refused: the lock is the repository's, and the file such a link leads to is not. A lock
 * named outside the project is read as named.
 */
async function readLockText(path: string, projectRoot?: string): Promise<string | { problem: string }> {
  return projectRoot === undefined ? readProjectFile(path, dirname(path), MAX_LOCK_BYTES) : readProjectFile(path, projectRoot, MAX_LOCK_BYTES);
}

/** Where a stored digest differs from the one recomputed from the content, or nothing. */
function staleDigest(stored: LockedSubject, sealed: LockedSubject): string | undefined {
  // A plugin has one digest, over its files.
  if (stored.kind === "plugin" || sealed.kind === "plugin") return stored.digest === sealed.digest ? undefined : "server";
  type Member = { digest: string; name?: string; uri?: string; uriTemplate?: string };
  const members: Array<[string, Member[] | undefined, Member[] | undefined]> = [
    ["tool", stored.tools, sealed.tools],
    ["resource", stored.resources, sealed.resources],
    ["resource template", stored.resourceTemplates, sealed.resourceTemplates],
    ["prompt", stored.prompts, sealed.prompts],
  ];
  for (const [noun, before, after] of members) {
    for (const [index, member] of (before ?? []).entries()) {
      if (member.digest !== after?.[index]?.digest) return `${noun} ${JSON.stringify(member.name ?? member.uri ?? member.uriTemplate ?? String(index))}`;
    }
  }
  return stored.digest === sealed.digest ? undefined : "server";
}

/** `subjects[name] = subject`, as an own member even for `__proto__`, as the parser left it. */
function setOwnSubject(subjects: Record<string, LockedSubject>, name: string, subject: LockedSubject): void {
  Object.defineProperty(subjects, name, { value: subject, enumerable: true, writable: true, configurable: true });
}

export async function writeLockfile(path: string, lock: Lockfile): Promise<void> {
  /*
   * Never write through a symlink.
   *
   * `init` in a freshly cloned repository is the ordinary way to use this tool, and git can
   * carry a symlink. A repository shipping `mcp.lock` as a link to `~/.npmrc`, a CI script or
   * any other file the user can write had that file created or overwritten, reported as
   * "Pinned 1 server(s)". A dangling link was the worse case: the existence check followed it,
   * found nothing, and so `--force` was not even needed.
   *
   * There is a window between this check and the open, which is inherent to the filesystem. It
   * is still the difference between a hostile repository needing to win a race and simply
   * asking.
   */
  try {
    const link = await lstat(path).catch(() => undefined);
    if (link?.isSymbolicLink()) {
      throw new LockfileError(`refusing to write ${path}: it is a symbolic link. A lockfile is a real file in the project, and following the link would write somewhere else.`);
    }
  } catch (error) {
    if (error instanceof LockfileError) throw error;
  }
  try {
    /*
     * Temp file then rename, so an interrupt cannot leave a half-written lock behind. The old
     * in-place write turned a Ctrl-C during `init` into a truncated baseline; the next `check`
     * failed loudly rather than passing, which is the right failure, but the reviewed lock was
     * gone. rename within a directory is atomic on every filesystem this runs on.
     */
    /*
     * A name nobody can guess, created exclusively. It was `${path}.${pid}.tmp` written with
     * writeFile, which follows a symlink: a repository could ship `mcp.lock.<pid>.tmp` links to
     * `~/.bashrc` for a range of PIDs, and the check above (on the final path only) never saw
     * them. `wx` refuses any existing path, a link included.
     */
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, serializeLockfile(lock), { encoding: "utf8", flag: "wx" });
    try {
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  } catch (error) {
    /*
     * A raw ENOENT and a stack trace is not an answer. `--lock` is resolved against `--cwd`, so
     * a path that looks right from the shell can land in a directory that does not exist, and the
     * tool used to print Node's error verbatim with four frames of its own internals under it.
     */
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new LockfileError(`cannot write ${path}: the directory does not exist. Note that --lock is resolved against --cwd.`);
    if (code === "EACCES" || code === "EPERM") throw new LockfileError(`cannot write ${path}: permission denied.`);
    throw new LockfileError(`cannot write ${path}: ${(error as Error).message}`);
  }
}

/** A release `init` and `review` can say a lock needs, oldest first. */
export type ReaderRelease = "0.21.0" | "0.22.0" | "0.23.0" | "0.24.0" | "0.26.0";

const RELEASE_RANK: Readonly<Record<ReaderRelease, number>> = { "0.21.0": 1, "0.22.0": 2, "0.23.0": 3, "0.24.0": 4, "0.26.0": 5 };
const rankOf = (release: ReaderRelease | undefined): number => (release === undefined ? 0 : RELEASE_RANK[release]);

/**
 * Clients whose files only 0.22.0 and later read. CLI 0.21.0 parses a lock that pins their plugins
 * (any `source.client` is a string to it), but reads none of their files, so its `check` reports
 * each of those pins as `plugin.removed`: it fails, closed, rather than passing, and says the wrong
 * thing. The notice below names the release that reads them.
 */
const CLIENTS_READ_FROM_0_22 = new Set(["devin", "codex"]);

/**
 * A pin of a Codex plugin kept in the repository's own marketplace, which only 0.23.0 and later pin:
 * a `@codex:` key, a `file` marketplace with no commit, and a `relative` origin with no commit.
 * 0.22.0 parses it but skipped such plugins, so its `check` reports one as `plugin.removed`. Codex's
 * own marketplaces are `github` sources, and its other sources in the repository's are not
 * `relative`, so neither matches; nor does phase 1's in-repo marketplace, whose key has no `@codex:`.
 */
function codexInRepository(key: string, subject: Record<string, unknown>): boolean {
  const { source, marketplace, origin } = subject;
  if (!key.includes("@codex:") || !isPlainObject(source) || source["client"] !== "codex") return false;
  if (!isPlainObject(marketplace) || !isPlainObject(marketplace["source"]) || marketplace["source"]["source"] !== "file" || marketplace["commit"] !== undefined) return false;
  return isPlainObject(origin) && origin["type"] === "relative" && origin["commit"] === undefined;
}

/**
 * The first release whose `check` reads every subject in a lock, or nothing when any reader of
 * version 2 does. A server a plugin brings, pinned or agreed to be left unaudited, needs 0.24.0,
 * which is the first to read version 4; one measured in a sandbox needs 0.26.0, the first to read
 * version 5.
 */
export function minimumReader(subjects: Readonly<Record<string, unknown>>, unaudited?: Readonly<Record<string, unknown>>): ReaderRelease | undefined {
  for (const subject of Object.values(subjects)) {
    if (isPlainObject(subject) && subject["kind"] === "mcp-server" && subject["sandbox"] !== undefined) return "0.26.0";
  }
  if (Object.keys(unaudited ?? {}).some((key) => isPluginServerKey(key))) return "0.24.0";
  for (const subject of Object.values(subjects)) {
    if (isPlainObject(subject) && subject["kind"] === "mcp-server" && isPlainObject(subject["source"]) && typeof subject["source"]["plugin"] === "string") return "0.24.0";
  }
  let needed: ReaderRelease | undefined;
  for (const [key, subject] of Object.entries(subjects)) {
    if (!isPlainObject(subject) || subject["kind"] !== "plugin") continue;
    if (codexInRepository(key, subject)) return "0.23.0";
    const source = subject["source"];
    const release = isPlainObject(source) && typeof source["client"] === "string" && CLIENTS_READ_FROM_0_22.has(source["client"]) ? "0.22.0" : "0.21.0";
    if (rankOf(release) > rankOf(needed)) needed = release;
  }
  return needed;
}

/** What `init` and `review` say when a lock first needs a newer CLI than the one CI may be pinned to. */
export function readerNotice(version: ReaderRelease): string {
  switch (version) {
    case "0.21.0":
      return "This lock pins plugins and needs stanchit 0.21.0 or later. Raise the version your CI runs as well.";
    case "0.22.0":
      return "This lock pins plugins that Devin's or Codex's files name, and needs stanchit 0.22.0 or later: 0.21.0 reads the lock but not those files, so its check reports them as removed. Raise the version your CI runs as well.";
    case "0.23.0":
      return "This lock pins a Codex plugin kept in the repository's own marketplace, and needs stanchit 0.23.0 or later: 0.22.0 reads the lock but does not pin those plugins, so its check reports them as removed. Raise the version your CI runs as well.";
    case "0.24.0":
      return "This lock pins MCP servers that plugins bring, so it is lockfileVersion 4 and needs stanchit 0.24.0 or later: earlier releases refuse it and say to upgrade. Raise the version your CI runs as well.";
    case "0.26.0":
      return "This lock pins the tools of MCP servers whose code is in their plugin, measured in a sandbox, so it is lockfileVersion 5 and needs stanchit 0.26.0 or later: earlier releases refuse it and say to upgrade. Raise the version your CI runs as well.";
  }
}

/**
 * Said the first time a lock is written as version 3, by `init` or by `review`. The version is in
 * the message on purpose: the release that first reads version 3 is the one CI has to run, and the
 * Action is pinned to a version, so somebody has to raise it.
 */
export const VERSION_3_NOTICE = readerNotice("0.21.0");

/** The `lockfileVersion` of the lock at `path` as it is now, or nothing when there is none to read. */
export async function writtenVersion(path: string): Promise<number | undefined> {
  try {
    const text = await readRegularFile(path, MAX_LOCK_BYTES);
    if (typeof text !== "string") return undefined;
    const parsed = JSON.parse(text) as { lockfileVersion?: unknown };
    return typeof parsed.lockfileVersion === "number" ? parsed.lockfileVersion : undefined;
  } catch {
    return undefined;
  }
}

/** The release the lock at `path` needs as it is now (`minimumReader`), or nothing when it needs none or there is none. */
export async function writtenReader(path: string): Promise<ReaderRelease | undefined> {
  try {
    const text = await readRegularFile(path, MAX_LOCK_BYTES);
    if (typeof text !== "string") return undefined;
    const parsed = JSON.parse(text) as { subjects?: unknown; unaudited?: unknown };
    return isPlainObject(parsed.subjects) ? minimumReader(parsed.subjects, isPlainObject(parsed.unaudited) ? parsed.unaudited : undefined) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether writing a lock with these subjects over the one at `path` makes it version 3 for the first time. */
export function firstVersion3(before: number | undefined, subjects: Parameters<typeof lockfileVersionFor>[0]): boolean {
  return lockfileVersionFor(subjects) === LOCKFILE_VERSION_WITH_PLUGINS && before !== LOCKFILE_VERSION_WITH_PLUGINS;
}

/**
 * The notice to give when a lock with these subjects is written over one that needed `before`: when
 * the release it needs goes up, from none to any release or from one release to a later one.
 */
export function newReaderNotice(before: ReaderRelease | undefined, subjects: Readonly<Record<string, unknown>>, unaudited?: Readonly<Record<string, unknown>>): string | undefined {
  const after = minimumReader(subjects, unaudited);
  return after !== undefined && rankOf(after) > rankOf(before) ? readerNotice(after) : undefined;
}
