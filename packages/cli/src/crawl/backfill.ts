/**
 * The change record for the runs before it was kept, rebuilt from the state branch's history.
 *
 * Every run commits the corpus as it left it, so a server's corpus file on the branch is its
 * sequence of captured surfaces: the file at a run's commit is what that run read (or, if the run
 * could not reach the server, what it already held). Diffing each server's file between the commits
 * of two consecutive runs is the comparison the later run made, and gives what the run itself
 * reported and then threw away: which kinds of change, how severe, and to which members.
 *
 * What is left out is what a run leaves out (run.ts): a server's first reading, which has nothing
 * to compare with; a re-baseline, where the collector changed and the server may not have
 * (CAPTURE_REVISION); and a run that could not reach the server. Which commit holds which run is
 * read from the history.json in each commit, not from the commit's date or message.
 *
 * It runs once, when the branch has no records.json, inside the workflow that owns the branch.
 * Every run after that appends its own events (records.ts).
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { diffLockfiles } from "../diff";
import { lockfileFromText } from "../lock/io";
import { LOCKFILE_VERSION, type LockedMcpServer, type LockedSubject } from "../lock/types";
import { own, setOwn } from "../lib/own";
import { corpusFile, CORPUS_DIR } from "./corpus";
import type { Records, RecordEvent, ServerRecord } from "./records";
import { addEvent, eventFrom, failingOf, lockedRemotes, namespaceOf, RECORDS_SOURCE, RECORDS_VERSION, recordableName } from "./records";
import type { History } from "./state";
import { HISTORY_FILE } from "./state";

/** Blobs read per `git cat-file` process, which bounds how much of the corpus is in memory at once. */
const BLOBS_PER_READ = 400;

export interface BackfillOptions {
  /** A git working directory or repository holding the state branch's history. */
  repo: string;
  /** The commit to rebuild up to: the state the next run starts from. */
  ref: string;
  now?: Date;
  onProgress?: (done: number, total: number) => void;
}

/** A diff between two commits that covers more than one run, because a run in between has no commit. */
export interface Span {
  from: string;
  to: string;
  runs: string[];
}

export interface CrossCheck {
  /** Servers whose rebuilt event count equals history.json's `driftEvents`. */
  matching: number;
  mismatched: number;
  /** A run listed the server in `driftedServers`, and the rebuild has no event for it then. */
  runOnly: Array<{ server: string; at: string; reason: "no-difference" | "unreadable" | "no-commit" | "re-baselined" | "unreachable" | "spanned" }>;
  /** The rebuild has an event the run did not count. */
  diffOnly: Array<{ server: string; at: string }>;
}

export interface BackfillResult {
  records: Records;
  commits: number;
  /** Runs history.json lists, and how many of them a commit was found for. */
  runs: number;
  runsWithCommit: number;
  /** Commits that held a run a later commit also holds (a correction), so were not used. */
  superseded: string[];
  /** Commits whose history.json names a run the final history does not. */
  unattributed: string[];
  spans: Span[];
  /** Corpus files compared. */
  compared: number;
  /** Skipped as re-baselines, as unreachable, and as files that could not be read as a lockfile. */
  skipped: { rebaselined: number; unreachable: number; unreadable: number };
  crossCheck: CrossCheck;
}

export class BackfillError extends Error {}

/**
 * `git <args>` in `repo`, its whole output. Plumbing only: nothing it runs reads attributes, hooks or
 * diff drivers. Exported for its tests.
 */
export function git(repo: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", repo, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new BackfillError(`git ${args[0]} failed (${code}): ${Buffer.concat(err).toString("utf8").trim().slice(0, 500)}`));
    });
    /*
     * git can exit before it reads its input -- not a repository, a ref it cannot resolve -- and
     * writing to it then fails with EPIPE. The exit code already says what went wrong; left
     * unhandled, the EPIPE would end the process instead of the backfill reporting it.
     */
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(input ?? "");
  });
}

/** Objects by name (`<sha>` or `<commit>:<path>`), in the order asked; undefined for one that is not there. */
async function readObjects(repo: string, names: string[]): Promise<Array<string | undefined>> {
  const found: Array<string | undefined> = [];
  for (let start = 0; start < names.length; start += BLOBS_PER_READ) {
    const chunk = names.slice(start, start + BLOBS_PER_READ);
    const out = await git(repo, ["cat-file", "--batch"], `${chunk.join("\n")}\n`);
    let at = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      const end = out.indexOf(10, at);
      if (end < 0) throw new BackfillError("git cat-file ended early");
      const header = out.toString("utf8", at, end).split(" ");
      if (header[1] === "missing" || header.length < 3) {
        found.push(undefined);
        at = end + 1;
        continue;
      }
      const size = Number(header[2]);
      found.push(out.toString("utf8", end + 1, end + 1 + size));
      at = end + 1 + size + 1;
    }
  }
  return found;
}

async function readHistoryAt(repo: string, commit: string): Promise<History | undefined> {
  const [text] = await readObjects(repo, [`${commit}:${HISTORY_FILE}`]);
  if (text === undefined) return undefined;
  try {
    const history = JSON.parse(text) as History;
    return history.version === 1 && Array.isArray(history.runs) ? { ...history, servers: history.servers ?? {}, failures: history.failures ?? {}, absent: history.absent ?? {} } : undefined;
  } catch {
    return undefined;
  }
}

interface TreeChange {
  status: string;
  before: string;
  after: string;
  path: string;
}

/** Corpus files that differ between two commits. */
async function corpusChanges(repo: string, from: string, to: string): Promise<TreeChange[]> {
  const fields = (await git(repo, ["diff-tree", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--raw", "-z", from, to, "--", CORPUS_DIR])).toString("utf8").split("\0");
  const changes: TreeChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, , before, after, status] = (fields[index] ?? "").split(" ");
    if (before === undefined || after === undefined || status === undefined) continue;
    changes.push({ status, before, after, path: fields[index + 1] ?? "" });
  }
  return changes;
}

/** Corpus files in one commit, by path. */
async function corpusTree(repo: string, commit: string): Promise<Map<string, string>> {
  const tree = new Map<string, string>();
  for (const entry of (await git(repo, ["ls-tree", "-r", "-z", commit, "--", CORPUS_DIR])).toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, type, sha] = entry.slice(0, tab).split(" ");
    if (type === "blob" && sha !== undefined) tree.set(entry.slice(tab + 1), sha);
  }
  return tree;
}

/** One server's corpus file, read as the crawl reads it (readCorpus), or undefined if the crawl could not have. */
function lockedServer(text: string | undefined, path: string): [string, LockedMcpServer] | undefined {
  if (text === undefined) return undefined;
  try {
    const entries = Object.entries(lockfileFromText(text, path).subjects);
    if (entries.length !== 1) return undefined;
    const [name, subject] = entries[0] as [string, LockedSubject];
    if (subject.kind !== "mcp-server" || corpusFile(name) !== path) return undefined;
    return [name, subject];
  } catch {
    return undefined;
  }
}

/** The address in a corpus file, read without the checks a comparison needs: it only names where the server was. */
function remotesIn(text: string | undefined, name: string): string[] {
  if (text === undefined) return [];
  try {
    const lock = JSON.parse(text) as { subjects?: Record<string, LockedSubject> };
    const subject = own(lock.subjects ?? {}, name);
    return typeof subject === "object" && subject !== null && typeof (subject as { transport?: unknown }).transport === "object" ? lockedRemotes(subject) : [];
  } catch {
    return [];
  }
}

const revisionOf = (history: History, name: string): number => own(history.servers, name)?.revision ?? 1;

/** Commits whose parents this clone does not have: where a `--depth` fetch stopped. */
async function shallowCommits(repo: string): Promise<Set<string>> {
  const path = resolve(repo, (await git(repo, ["rev-parse", "--git-path", "shallow"])).toString("utf8").trim());
  const text = await readFile(path, "utf8").catch(() => "");
  return new Set(text.split("\n").filter(Boolean));
}

export async function backfillRecords(options: BackfillOptions): Promise<BackfillResult> {
  const { repo } = options;
  // Not an option to git, whatever it says.
  if (options.ref.startsWith("-")) throw new BackfillError(`${options.ref} is not a commit in ${repo}`);
  const tip = (await git(repo, ["rev-parse", "--verify", "--quiet", `${options.ref}^{commit}`]).catch(() => {
    throw new BackfillError(`${options.ref} is not a commit in ${repo}`);
  })).toString("utf8").trim();
  const commits = (await git(repo, ["rev-list", "--reverse", "--first-parent", tip])).toString("utf8").split("\n").filter(Boolean);
  // A shallow fetch ends the walk early, and the runs before where it stopped would pass for runs with no commit.
  const shallow = await shallowCommits(repo);
  const cut = commits.find((commit) => shallow.has(commit));
  if (cut !== undefined) throw new BackfillError(`the history of ${options.ref} stops at ${cut}, where a shallow fetch ended: fetch all of it (git fetch --unshallow) first`);
  const final = await readHistoryAt(repo, tip);
  if (final === undefined) throw new BackfillError(`${options.ref} has no ${HISTORY_FILE} this build can read`);

  /*
   * Which commit holds which run: the run its history.json ends with. Where two commits end with
   * the same run, the later holds it -- the state was corrected after the run, as on 12 November,
   * when the run's 2,300 "drifted" servers were re-recorded as re-baselined -- and the earlier is
   * superseded. A commit whose last run the final history does not list is not used at all.
   */
  const runIndex = new Map(final.runs.map((run, index) => [run.at, index]));
  const holder = new Map<number, { commit: string; position: number }>();
  const superseded: string[] = [];
  const unattributed: string[] = [];
  for (const [position, commit] of commits.entries()) {
    const history = await readHistoryAt(repo, commit);
    const index = history?.runs.at(-1) === undefined ? undefined : runIndex.get(history.runs.at(-1)!.at);
    if (index === undefined) {
      unattributed.push(commit);
      continue;
    }
    const earlier = holder.get(index);
    if (earlier !== undefined) superseded.push(earlier.commit);
    holder.set(index, { commit, position });
  }

  // Runs in order, each with its commit; a commit out of order with the runs is not trusted to hold its run.
  const commitOf: Array<string | null> = [];
  let lastPosition = -1;
  for (let index = 0; index < final.runs.length; index += 1) {
    const held = holder.get(index);
    if (held === undefined || held.position <= lastPosition) {
      commitOf.push(null);
      continue;
    }
    commitOf.push(held.commit);
    lastPosition = held.position;
  }

  const events = new Map<string, RecordEvent[]>();
  const expected = new Map<string, Set<number>>();
  for (const [index, run] of final.runs.entries()) {
    for (const name of run.driftedServers ?? []) {
      const runs = expected.get(name) ?? new Set<number>();
      runs.add(index);
      expected.set(name, runs);
    }
  }
  const why = new Map<string, CrossCheck["runOnly"][number]["reason"]>();
  const note = (name: string, index: number, reason: CrossCheck["runOnly"][number]["reason"]): void => {
    if (expected.get(name)?.has(index)) why.set(`${index}\0${name}`, reason);
  };

  const spans: Span[] = [];
  const skipped = { rebaselined: 0, unreachable: 0, unreadable: 0 };
  let compared = 0;
  // The last version of each file a later commit deleted: a pruned server's address is read from it.
  const lastSeen = new Map<string, string>();

  let base: { commit: string; index: number; history: History } | undefined;
  const pairs = commitOf.filter((commit) => commit !== null).length;
  let done = 0;
  for (let index = 0; index < final.runs.length; index += 1) {
    const commit = commitOf[index];
    if (commit === null || commit === undefined) continue;
    const history = await readHistoryAt(repo, commit);
    if (history === undefined) continue;
    options.onProgress?.(++done, pairs);

    if (base === undefined) {
      // The first state on record. With no state before it, the runs up to it cannot be compared.
      for (let missed = 1; missed <= index; missed += 1) for (const name of final.runs[missed]?.driftedServers ?? []) note(name, missed, "no-commit");
      base = { commit, index, history };
      continue;
    }

    const covered = final.runs.slice(base.index + 1, index + 1);
    const span = covered.length > 1;
    if (span) {
      spans.push({ from: base.commit, to: commit, runs: covered.map((run) => run.at) });
    }
    const coveredAts = new Set(covered.map((run) => run.at));
    const run = final.runs[index]!;

    const changes = await corpusChanges(repo, base.commit, commit);
    for (const change of changes) if (change.status === "D") lastSeen.set(change.path, change.before);
    const modified = changes.filter((change) => change.status === "M");
    for (let start = 0; start < modified.length; start += BLOBS_PER_READ / 2) {
      const chunk = modified.slice(start, start + BLOBS_PER_READ / 2);
      const texts = await readObjects(repo, chunk.flatMap((change) => [change.before, change.after]));
      for (const [position, change] of chunk.entries()) {
        const before = lockedServer(texts[position * 2], change.path);
        const after = lockedServer(texts[position * 2 + 1], change.path);
        if (before === undefined || after === undefined || before[0] !== after[0]) {
          skipped.unreadable += 1;
          const name = (before ?? after)?.[0];
          if (name !== undefined) for (let k = base.index + 1; k <= index; k += 1) note(name, k, "unreadable");
          continue;
        }
        const name = after[0];

        /*
         * A re-baseline: the collector changed, so the two readings are not like for like. The run's
         * own history marks it twice -- the baseline's capture revision moved, and the server's
         * window restarted at the run -- and either is enough.
         */
        const observation = own(history.servers, name);
        const rebaselined =
          revisionOf(base.history, name) !== revisionOf(history, name) ||
          (observation?.windowStart !== undefined && coveredAts.has(observation.windowStart)) ||
          (own(final.servers, name)?.windowStart !== undefined && coveredAts.has(own(final.servers, name)!.windowStart!));
        if (rebaselined) {
          skipped.rebaselined += 1;
          for (let k = base.index + 1; k <= index; k += 1) note(name, k, "re-baselined");
          continue;
        }
        // A run that could not reach the server did not rewrite its file; a file that moved anyway was not read by that run.
        if (!span && own(history.failures, name)?.lastFailedAt === run.at) {
          skipped.unreachable += 1;
          note(name, index, "unreachable");
          continue;
        }

        compared += 1;
        const found = diffLockfiles(
          { lockfileVersion: LOCKFILE_VERSION, subjects: { [name]: before[1] } },
          { lockfileVersion: LOCKFILE_VERSION, subjects: { [name]: after[1] } },
        );
        if (found.length === 0) {
          for (let k = base.index + 1; k <= index; k += 1) note(name, k, "no-difference");
          continue;
        }

        /*
         * Across a missing commit the two readings may be several runs apart, and one diff cannot say
         * which of them saw which change. It is put on the last of those runs that counted the server
         * as drifted, and is one event where there may have been more: `driftEvents` then says more
         * than `events` holds, which the record allows and the reader shows.
         */
        let at = run.at;
        if (span) {
          const drifted = [...coveredAts].filter((candidate) => expected.get(name)?.has(runIndex.get(candidate)!) === true);
          if (drifted.length === 0) continue;
          at = drifted.at(-1)!;
          for (const candidate of drifted.slice(0, -1)) note(name, runIndex.get(candidate)!, "spanned");
        }
        events.set(name, addEvent(events.get(name) ?? [], eventFrom(at, found)));
      }
    }
    base = { commit, index, history };
  }

  // Where each server was last reached: its file at the tip, or the last version before it was pruned.
  const tree = await corpusTree(repo, tip);
  const names = Object.keys(final.servers).filter(recordableName);
  const blobs = names.map((name) => tree.get(corpusFile(name)) ?? lastSeen.get(corpusFile(name)));
  const remotes = new Map<string, string[]>();
  for (let start = 0; start < names.length; start += BLOBS_PER_READ) {
    const chunk = names.slice(start, start + BLOBS_PER_READ).flatMap((name, offset) => {
      const sha = blobs[start + offset];
      return sha === undefined ? [] : [{ name, sha }];
    });
    const read = await readObjects(repo, chunk.map((entry) => entry.sha));
    for (const [offset, entry] of chunk.entries()) remotes.set(entry.name, remotesIn(read[offset], entry.name));
  }

  const servers = Object.create(null) as Record<string, ServerRecord>;
  for (const name of names) {
    const observation = final.servers[name]!;
    setOwn(servers, name, {
      namespace: namespaceOf(name),
      remotes: remotes.get(name) ?? [],
      // The registry's word, which the state branch never kept: the next run fills these in for every server it lists.
      packages: [],
      repository: null,
      websiteUrl: null,
      firstSeenAt: observation.firstSeenAt,
      lastCheckedAt: observation.lastCheckedAt,
      comparisons: observation.comparisons,
      driftEvents: observation.driftEvents,
      failing: failingOf(own(final.failures, name)),
      events: events.get(name) ?? [],
    });
  }

  // Run by run, against the runs' own `driftedServers`, which is what `driftEvents` counts.
  const runOnly: CrossCheck["runOnly"] = [];
  const diffOnly: CrossCheck["diffOnly"] = [];
  for (const [name, runs] of expected) {
    if (!recordableName(name)) continue;
    const rebuilt = new Set((events.get(name) ?? []).map((event) => event.at));
    for (const index of runs) {
      const at = final.runs[index]!.at;
      if (!rebuilt.has(at)) runOnly.push({ server: name, at, reason: why.get(`${index}\0${name}`) ?? (commitOf[index] === null ? "no-commit" : "no-difference") });
    }
  }
  for (const [name, list] of events) {
    for (const event of list) if (expected.get(name)?.has(runIndex.get(event.at)!) !== true) diffOnly.push({ server: name, at: event.at });
  }
  let matching = 0;
  for (const name of names) if (servers[name]!.events.length === final.servers[name]!.driftEvents) matching += 1;

  const sortedServers = Object.create(null) as Record<string, ServerRecord>;
  for (const name of Object.keys(servers).sort()) setOwn(sortedServers, name, servers[name]!);

  return {
    records: {
      version: RECORDS_VERSION,
      generatedAt: (options.now ?? new Date()).toISOString(),
      source: RECORDS_SOURCE,
      runs: final.runs.map((run, index) => ({ at: run.at, commit: commitOf[index] ?? null })),
      servers: sortedServers,
    },
    commits: commits.length,
    runs: final.runs.length,
    runsWithCommit: commitOf.filter((commit) => commit !== null).length,
    superseded,
    unattributed,
    spans,
    compared,
    skipped,
    crossCheck: { matching, mismatched: names.length - matching, runOnly, diffOnly },
  };
}
