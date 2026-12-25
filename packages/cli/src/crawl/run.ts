/** One pass over the corpus: capture every server, compare against the pinned snapshot. */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { diffLockfiles } from "../diff";
import type { Change } from "../diff/types";
import { buildLockedServer } from "../lock/build";
import type { Lockfile, LockedMcpServer } from "../lock/types";
import { LOCKFILE_VERSION, mcpServers } from "../lock/types";
import { captureSurface } from "../mcp/capture";
import { isAuthFailure } from "../mcp/types";
import { own, setOwn } from "../lib/own";
import { discardFetch, runFetch } from "./sandbox";
import type { Corpus, CrawlTarget } from "./registry";
import type { FailureStreak, History, Outcome, RunRecord, ServerObservation } from "./state";
import { CAPTURE_REVISION, emptyHistory, PRUNE_AFTER_ABSENT_RUNS, readHistory, writeHistory } from "./state";
import { readCorpus, writeCorpus } from "./corpus";
import type { Records, ServerMeta } from "./records";
import { readRecords, recordRun, RECORDS_FILE, writeRecords } from "./records";

export interface CrawlOptions {
  stateDir: string;
  corpus: Corpus;
  timeoutMs?: number;
  concurrency?: number;
  /** Minimum gap between starting requests. Hundreds of third-party hosts deserve a queue, not a flood. */
  delayMs?: number;
  /** Minimum gap between requests aimed at the same host. See `mapWithLimit`. */
  hostDelayMs?: number;
  now?: Date;
  /**
   * The state-branch commit the state directory was checked out at, which holds the run before
   * this one. The change record names the commit behind each run, and a run cannot name its own:
   * that commit is made after it ends, so the next run names it.
   */
  stateCommit?: string;
  /**
   * When to stop starting servers, as a time in milliseconds. A server already started is read to
   * the end; the rest are not reached this run. The job running the crawl is cancelled at its time
   * limit, and a cancelled run records nothing at all, so the crawl stops itself first and records
   * what it read.
   */
  deadline?: number;
  onProgress?: (done: number, total: number, name: string, outcome: Outcome) => void;
}

export interface CrawlResult {
  run: RunRecord;
  history: History;
  /** Every change seen this pass, for the detailed section of the report. */
  changes: Change[];
  /** Servers this run had a baseline for, read from the state directory before it started. */
  baselines: number;
  /** Corpus files that could not be read, so those servers started over. Should be empty. */
  unreadable: string[];
  /** Subjects dropped from the corpus lock because the registry no longer lists them. */
  pruned: string[];
  /** The change record as this run left it. See records.ts. */
  records: Records;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The host a target is dialled at, or nothing for a stdio server, which contacts no one. */
function hostOf(target: CrawlTarget): string | undefined {
  if (target.transport.type === "stdio") return undefined;
  try {
    return new URL(target.transport.url).host;
  } catch {
    return undefined;
  }
}

/**
 * The order items are started in, as indices into `items`: each host's items spread evenly over
 * the pass instead of one after another.
 *
 * The registry lists servers by name, and one operator's servers share a name prefix and a host:
 * on 23 December 2026, 625 `app.apick/*` servers in a row on one host, then 235 `com.a2awire/*`.
 * Each waited its turn for the host, a second apart, and every worker was soon waiting on the
 * same host, so the crawl ran at one server a second for a quarter of an hour. That pushed the
 * job past its time limit on many days, and a cancelled run records nothing. Spread out, a host's
 * turns come round about as often as its share of the corpus, which is rarely within a second.
 *
 * The j-th of a group's n items goes (j + phase) / n of the way through, where phase is how far in
 * the group first appears. A host with several items is a group. Every item on a host of its own,
 * or on none, is one group together, spread the same way, so the stretch of names a large host
 * used to fill does not leave its items side by side with nothing to put between them. Within a
 * group the original order is kept. Exported for the tests.
 */
export function startOrder<T>(items: readonly T[], hostOfItem: (item: T) => string | undefined): number[] {
  const hosts = items.map(hostOfItem);
  const counts = new Map<string, number>();
  for (const host of hosts) if (host !== undefined) counts.set(host, (counts.get(host) ?? 0) + 1);

  // "" is the group of items alone on their host; no host name is empty.
  const groups = new Map<string, number[]>();
  hosts.forEach((host, index) => {
    const key = host !== undefined && (counts.get(host) ?? 0) > 1 ? host : "";
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [index]);
    else group.push(index);
  });

  const keyed: Array<{ index: number; key: number }> = [];
  for (const group of groups.values()) {
    const phase = (group[0] as number) / items.length;
    group.forEach((index, j) => keyed.push({ index, key: (j + phase) / group.length }));
  }
  keyed.sort((a, b) => a.key - b.key || a.index - b.index);
  return keyed.map((entry) => entry.index);
}

export interface StartOptions {
  /** No item is started at or after this time, in milliseconds. Its result stays undefined. */
  until?: number;
  /**
   * Where in the start order to begin, as a fraction of it; the order wraps round. Rotating a
   * spread order keeps it spread: the seam joins each host's last turn to its first, a turn apart.
   */
  startAt?: number;
}

/** Exported for the tests. */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  delayMs: number,
  hostDelayMs: number,
  hostOfItem: (item: T) => string | undefined,
  worker: (item: T) => Promise<R>,
  options: StartOptions = {},
): Promise<Array<R | undefined>> {
  // Results stay in the order of `items`, whatever order they were started in. Filled, not sparse,
  // so an item never started reads as undefined to every way of walking the array.
  const results: Array<R | undefined> = Array.from({ length: items.length }, () => undefined);
  const spread = startOrder(items, hostOfItem);
  const offset = Math.floor((((options.startAt ?? 0) % 1) + 1) % 1 * spread.length);
  const order = [...spread.slice(offset), ...spread.slice(0, offset)];
  const until = options.until ?? Number.POSITIVE_INFINITY;
  let next = 0;
  let earliestStart = 0;
  /*
   * The global clock caps what leaves this process; it says nothing about where any of it lands.
   * One operator hosting twenty of the servers in the corpus took twenty requests inside a
   * second while the aggregate rate looked polite, which is the operator's view of a flood.
   */
  const hostFreeAt = new Map<string, number>();

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        if (Date.now() >= until) return;
        const index = order[next++];
        if (index === undefined) return;
        const item = items[index] as T;

        // A shared clock rather than a per-worker sleep: the point is to cap the rate at which
        // requests leave this process, not to slow each worker down independently.
        if (delayMs > 0 || hostDelayMs > 0) {
          const host = hostOfItem(item);
          const now = Date.now();
          /*
           * The process's slot is taken from the shared clock before any wait for the host, and
           * the clock moves on from that slot. It used to move on from the host's turn, so one
           * worker waiting on a busy host held back every other worker, whatever host each had
           * next: the whole crawl went at that one host's pace.
           */
          const slot = Math.max(now, earliestStart);
          earliestStart = slot + delayMs;
          const start = Math.max(slot, host === undefined ? 0 : (hostFreeAt.get(host) ?? 0));
          if (host !== undefined) hostFreeAt.set(host, start + hostDelayMs);
          if (start > now) await sleep(start - now);
        }
        results[index] = await worker(item);
      }
    }),
  );
  return results;
}

interface Captured {
  target: CrawlTarget;
  entry?: LockedMcpServer;
  failure?: "auth-required" | "unreachable";
}

/**
 * Every endpoint the entry advertises, in order, until one answers.
 *
 * A credential wall is not a reason to try the next one: it is a definitive answer about this
 * server -- it exists, it works, and it will not talk to us -- and re-dialling its other URLs
 * only hands the operator a second rejected request to log.
 */
async function captureAny(target: CrawlTarget, timeoutMs: number): Promise<Captured> {
  /*
   * A registry package is fetched first, with the network and none of its code, then run with
   * neither; see sandbox.ts. The volume it was fetched into goes either way.
   */
  if (target.fetch) {
    const fetched = await runFetch(target.fetch, Math.max(timeoutMs, 120_000));
    try {
      if (!fetched.ok) return { target, failure: "unreachable" };
      return await captureCandidates(target, timeoutMs);
    } finally {
      await discardFetch(target.fetch);
    }
  }
  return captureCandidates(target, timeoutMs);
}

async function captureCandidates(target: CrawlTarget, timeoutMs: number): Promise<Captured> {
  const candidates = [target.transport, ...(target.alternates ?? [])];

  for (const transport of candidates) {
    const attempt: CrawlTarget = { ...target, transport };
    try {
      const surface = await captureSurface(attempt, timeoutMs);
      return { target: attempt, entry: buildLockedServer(attempt, surface) };
    } catch (error) {
      if (isAuthFailure(error)) return { target: attempt, failure: "auth-required" };
    }
  }
  return { target, failure: "unreachable" };
}

export async function crawl(options: CrawlOptions): Promise<CrawlResult> {
  const { stateDir, corpus } = options;
  const now = options.now ?? new Date();
  const at = now.toISOString();

  await mkdir(stateDir, { recursive: true });
  /*
   * Read file by file. It used to be one lockfile read with `.catch(() => empty)`, so a state that
   * could not be read looked exactly like a first run -- which is what every run looked like for
   * a week while the state could not be saved. A file that cannot be read now costs that one
   * server its baseline, and the count is reported.
   */
  const stored = await readCorpus(stateDir);
  const previous: Lockfile = { lockfileVersion: LOCKFILE_VERSION, subjects: stored.subjects };
  const history = await readHistory(stateDir).catch(() => emptyHistory());
  // Before the capture, which takes most of an hour: a record that cannot be read stops the run here.
  const storedRecords = await readRecords(stateDir);
  const startedFrom = history.runs.at(-1)?.at;

  let done = 0;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const captured = await mapWithLimit(
    corpus.targets,
    options.concurrency ?? 8,
    options.delayMs ?? 50,
    options.hostDelayMs ?? 1_000,
    hostOf,
    async (target): Promise<Captured> => {
      const result = await captureAny(target, timeoutMs);
      const outcome: Outcome = result.failure ?? (own(previous.subjects, target.name) ? "stable" : "baseline");
      options.onProgress?.(++done, corpus.targets.length, target.name, outcome);
      return result;
    },
    {
      until: options.deadline,
      /*
       * A different point each day, a golden-ratio step round the order, so a run its deadline cuts
       * short leaves out a different stretch of the corpus each time rather than the same servers.
       */
      startAt: (Math.floor(now.getTime() / 86_400_000) * 0.6180339887498949) % 1,
    },
  );
  const notReached = captured.filter((result) => result === undefined).length;

  /*
   * Only servers captured on this pass are diffed. A server we could not reach is absent from
   * the fresh snapshot, and diffing the whole corpus would report it as removed -- drift that
   * says nothing about the server and everything about the network.
   */
  const fresh: Record<string, LockedMcpServer> = {};
  const comparable: Record<string, LockedMcpServer> = {};
  /** Captured, with a baseline the current collector would not have recorded the same way. */
  const rebaselined = new Set<string>();
  for (const result of captured) {
    if (result?.entry === undefined) continue;
    // Own members only: a registry can list a server called `constructor` as well as anybody.
    setOwn(fresh, result.target.name, result.entry);
    const prior = own(previous.subjects, result.target.name);
    if (!prior) continue;
    if ((own(history.servers, result.target.name)?.revision ?? 1) !== CAPTURE_REVISION) rebaselined.add(result.target.name);
    else setOwn(comparable, result.target.name, prior);
  }

  const changes = diffLockfiles(
    { lockfileVersion: LOCKFILE_VERSION, subjects: comparable },
    { lockfileVersion: LOCKFILE_VERSION, subjects: Object.fromEntries(Object.keys(comparable).map((name) => [name, fresh[name] as LockedMcpServer])) },
  );
  const driftedServers = [...new Set(changes.map((change) => change.server))].sort();

  const outcomes: Record<Outcome, number> = { baseline: 0, stable: 0, drifted: 0, rebaselined: 0, "auth-required": 0, unreachable: 0 };
  const protocols: Record<string, number> = {};
  const changeKinds: Record<string, number> = {};
  for (const change of changes) changeKinds[change.kind] = (changeKinds[change.kind] ?? 0) + 1;

  for (const result of captured) {
    // Not started before the deadline: no reading and no failure, so nothing about it changes.
    if (result === undefined) continue;
    const name = result.target.name;
    if (result.failure) {
      outcomes[result.failure] += 1;
      /*
       * A streak, not a tally. Without the run of consecutive failures a server that retired
       * months ago is indistinguishable from one that blinked once, and both quietly depress
       * the coverage the report publishes.
       */
      const prior = own(history.failures, name);
      const streak: FailureStreak =
        prior === undefined || prior.kind !== result.failure
          ? { consecutive: 1, kind: result.failure, firstFailedAt: at, lastFailedAt: at }
          : { ...prior, consecutive: prior.consecutive + 1, lastFailedAt: at };
      setOwn(history.failures, name, streak);
      continue;
    }
    delete history.failures[name];

    const entry = result.entry as LockedMcpServer;
    const revision = `${entry.protocol.era}/${entry.protocol.version}`;
    protocols[revision] = (protocols[revision] ?? 0) + 1;

    const isBaseline = own(previous.subjects, name) === undefined;
    const isRebaseline = rebaselined.has(name);
    const drifted = driftedServers.includes(name);
    outcomes[isBaseline ? "baseline" : isRebaseline ? "rebaselined" : drifted ? "drifted" : "stable"] += 1;

    const observation: ServerObservation = own(history.servers, name) ?? { firstSeenAt: at, lastCheckedAt: at, comparisons: 0, driftEvents: 0 };
    if (isRebaseline) {
      // The window being closed was real observation and still counts; the gap to this reading is not.
      const start = Date.parse(observation.windowStart ?? observation.firstSeenAt);
      const end = Date.parse(observation.lastCheckedAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) observation.priorObservedDays = (observation.priorObservedDays ?? 0) + (end - start) / 86_400_000;
      observation.windowStart = at;
    }
    observation.revision = CAPTURE_REVISION;
    observation.lastCheckedAt = at;
    observation.protocol = revision;
    if (!isBaseline && !isRebaseline) observation.comparisons += 1;
    if (drifted) {
      observation.driftEvents += 1;
      observation.lastChangedAt = at;
    }
    setOwn(history.servers, name, observation);
  }

  const run: RunRecord = {
    at,
    targets: corpus.targets.length,
    outcomes,
    changeKinds,
    protocols,
    corpus: corpus.stats,
    driftedServers,
    ...(notReached > 0 ? { notReached } : {}),
  };
  history.runs.push(run);

  /*
   * Servers we could not reach keep their previous entry, so a transient outage does not erase a
   * baseline that took weeks to accumulate. A server the registry no longer lists is a different
   * case: it will never be dialled again, so holding its snapshot forever is only a corpus lock
   * that grows without bound. It takes a week of consecutive absences, because one short walk is
   * not evidence of a delisting -- and on a truncated walk, which is missing targets for reasons
   * that have nothing to do with the registry's contents, nothing is pruned at all.
   */
  const inCorpus = new Set(corpus.targets.map((target) => target.name));
  // The crawl pins MCP servers and nothing else; a corpus file holding anything else is not carried.
  const subjects: Record<string, LockedMcpServer> = { ...Object.fromEntries(mcpServers(previous)), ...fresh };
  const pruned: string[] = [];

  for (const name of Object.keys(subjects)) {
    if (inCorpus.has(name)) {
      delete history.absent[name];
      continue;
    }
    if (corpus.stats.truncated) continue;

    const absences = (own(history.absent, name) ?? 0) + 1;
    if (absences < PRUNE_AFTER_ABSENT_RUNS) {
      setOwn(history.absent, name, absences);
      continue;
    }
    // The observation in `history.servers` stays: it is the record of what was measured while
    // the server existed, and the all-time rate is computed from it.
    delete history.absent[name];
    delete history.failures[name];
    delete subjects[name];
    pruned.push(name);
  }

  const meta = new Map<string, ServerMeta>();
  for (const target of corpus.targets) if (target.registry !== undefined) meta.set(target.name, target.registry);
  const records = recordRun(storedRecords, {
    history,
    changes,
    at,
    meta,
    // A pruned server's address is read from the snapshot it had before this run dropped it.
    locked: (name) => own(subjects, name) ?? own(previous.subjects, name),
    started: options.stateCommit !== undefined && startedFrom !== undefined ? { at: startedFrom, commit: options.stateCommit } : undefined,
    now: options.now ?? new Date(),
  });

  await writeCorpus(stateDir, subjects);
  await writeHistory(stateDir, history);
  await writeRecords(join(stateDir, RECORDS_FILE), records);

  return { run, history, changes, pruned: pruned.sort(), baselines: Object.keys(stored.subjects).length, unreadable: stored.unreadable, records };
}
