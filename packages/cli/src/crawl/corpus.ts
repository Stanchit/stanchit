/**
 * The crawl's pinned corpus, one lockfile per server.
 *
 * It was one `corpus.lock` holding every server, and at 6,215 servers that file was 305 MB. GitHub
 * refuses any file over 100 MB, so the commit that saves the crawl's state failed every day: the
 * crawl ran, measured, and threw the measurement away, and the next run started from nothing and
 * reported "not enough history yet" again. The rate the project exists to measure never began to
 * accumulate.
 *
 * One file per server fixes that and is better in its own right. No file is anywhere near the
 * limit (the largest server is a few megabytes); a day's commit changes only the servers that
 * moved, so git stores the difference rather than another copy of everything; and a server's
 * history is `git log` on one file.
 *
 * Each file is an ordinary `mcp.lock` of one server, written and read by the same code the product
 * ships, so the crawl remains the largest thing that exercises the format.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isMcpServer, LOCKFILE_VERSION } from "../lock/types";
import type { LockedMcpServer, LockedSubject } from "../lock/types";
import { readLockfile, writeLockfile } from "../lock/io";
import { lockedRemotes } from "./records";

/** Where the per-server lockfiles live, under the state directory. */
export const CORPUS_DIR = "corpus";
/** The single file the corpus used to be. Read once, so existing state carries over, then removed. */
export const LEGACY_CORPUS_LOCK = "corpus.lock";

const SUFFIX = ".lock";

/**
 * Where one server's lockfile goes, relative to the state directory.
 *
 * Registry names hold `/` and could differ only in case, which two filesystems in common use
 * would merge, so the name is not the path. A hash is: its first two characters pick one of 256
 * directories, which keeps every directory small enough to list, and the rest keeps the file
 * unique. The readable part is only for whoever browses the branch.
 */
export function corpusFile(name: string): string {
  const hash = createHash("sha256").update(name).digest("hex");
  const readable = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, 80) || "server";
  return join(CORPUS_DIR, hash.slice(0, 2), `${readable}-${hash.slice(2, 14)}${SUFFIX}`);
}

async function lockfilesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const shard of await readdir(dir).catch(() => [] as string[])) {
    const shardPath = join(dir, shard);
    if (!(await lstat(shardPath)).isDirectory()) continue;
    for (const file of await readdir(shardPath)) if (file.endsWith(SUFFIX)) found.push(join(shardPath, file));
  }
  return found.sort();
}

export interface CorpusRead {
  subjects: Record<string, LockedSubject>;
  /**
   * Files that could not be read, relative to the state directory. Each costs one server its
   * baseline and nothing more: one bad file must not make the whole corpus look empty, which is
   * how a broken state used to pass for a first run.
   */
  unreadable: string[];
  /** Whether the old single-file corpus was there, and so read. */
  legacy: boolean;
}

const hasLegacy = (stateDir: string): Promise<boolean> => lstat(join(stateDir, LEGACY_CORPUS_LOCK)).then((stat) => stat.isFile(), () => false);

/** The one server in a corpus file, or an error when the file is not that server's. */
async function readServerFile(stateDir: string, path: string): Promise<[name: string, subject: LockedSubject]> {
  const lock = await readLockfile(path);
  const entries = Object.entries(lock.subjects);
  if (entries.length !== 1) throw new Error("not a lockfile of one server");
  const [name, subject] = entries[0]!;
  // A file whose name does not match where it lives was put there by something else.
  if (corpusFile(name) !== relative(stateDir, path)) throw new Error("in the wrong place for the server it names");
  return [name, subject];
}

/**
 * Every pinned server, from the per-server files and, if it is still there, the old single file.
 *
 * All of them at once, so not for a crawl of the whole registry: see `indexCorpus`.
 */
export async function readCorpus(stateDir: string): Promise<CorpusRead> {
  const subjects: Record<string, LockedSubject> = {};
  const unreadable: string[] = [];

  const legacy = await hasLegacy(stateDir);
  if (legacy) {
    try {
      Object.assign(subjects, (await readLockfile(join(stateDir, LEGACY_CORPUS_LOCK))).subjects);
    } catch {
      unreadable.push(LEGACY_CORPUS_LOCK);
    }
  }

  // After the legacy file, so a per-server file -- the newer record -- wins where both exist.
  for (const path of await lockfilesUnder(join(stateDir, CORPUS_DIR))) {
    try {
      const [name, subject] = await readServerFile(stateDir, path);
      subjects[name] = subject;
    } catch {
      unreadable.push(relative(stateDir, path));
    }
  }
  return { subjects, unreadable, legacy };
}

export interface CorpusIndex {
  /** Every pinned server's name, and the addresses its lock was read at. */
  pinned: Map<string, string[]>;
  /** As in `CorpusRead`. */
  unreadable: string[];
}

/**
 * What is pinned, without keeping it. Each file is read and checked, one at a time, and only its
 * server's name and addresses are held: the snapshots themselves were about 3 GB of heap at 39,496
 * servers, which is a crawl's memory gone before its first request.
 */
export async function indexCorpus(stateDir: string): Promise<CorpusIndex> {
  const pinned = new Map<string, string[]>();
  const unreadable: string[] = [];
  for (const path of await lockfilesUnder(join(stateDir, CORPUS_DIR))) {
    try {
      const [name, subject] = await readServerFile(stateDir, path);
      // The crawl pins MCP servers and nothing else; a corpus file holding anything else is not carried.
      if (!isMcpServer(subject)) throw new Error("not a lockfile of an MCP server");
      pinned.set(name, lockedRemotes(subject));
    } catch {
      unreadable.push(relative(stateDir, path));
    }
  }
  return { pinned, unreadable };
}

/** One pinned server's snapshot, for a name `indexCorpus` listed. */
export async function readPinned(stateDir: string, name: string): Promise<LockedMcpServer> {
  const [, subject] = await readServerFile(stateDir, join(stateDir, corpusFile(name)));
  if (!isMcpServer(subject)) throw new Error(`${corpusFile(name)} does not hold an MCP server`);
  return subject;
}

/** Writes one server's file. Under `dir`, which is the state directory or a run's progress. */
export async function writeServerFile(dir: string, name: string, subject: LockedSubject): Promise<void> {
  const path = join(dir, corpusFile(name));
  await mkdir(dirname(path), { recursive: true });
  // No `generatedBy`: it would change every file on every release, and say nothing a run's own
  // record in history.json does not.
  await writeLockfile(path, { lockfileVersion: LOCKFILE_VERSION, subjects: { [name]: subject } });
}

/** Splits the old single file, on a state that still has one, into a file per server. What could not be read. */
export async function splitLegacyCorpus(stateDir: string): Promise<string[]> {
  if (!(await hasLegacy(stateDir))) return [];
  const { subjects, unreadable } = await readCorpus(stateDir);
  await writeCorpus(stateDir, subjects);
  return unreadable;
}

/**
 * The corpus as `subjects`, one file per server: every one written, every file for a server no
 * longer in it removed, and the old single file removed once its contents are in the new form.
 */
export async function writeCorpus(stateDir: string, subjects: Record<string, LockedSubject>): Promise<{ written: number; removed: number }> {
  const wanted = new Set<string>();
  for (const [name, subject] of Object.entries(subjects).sort(([a], [b]) => a.localeCompare(b))) {
    wanted.add(corpusFile(name));
    await writeServerFile(stateDir, name, subject);
  }

  let removed = 0;
  for (const path of await lockfilesUnder(join(stateDir, CORPUS_DIR))) {
    if (wanted.has(relative(stateDir, path))) continue;
    await rm(path);
    removed += 1;
  }
  await rm(join(stateDir, LEGACY_CORPUS_LOCK), { force: true });
  return { written: wanted.size, removed };
}
