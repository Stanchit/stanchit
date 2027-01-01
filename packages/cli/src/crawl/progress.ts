/**
 * What a run has read so far, on disk while it runs.
 *
 * The crawl used to hold every server's previous snapshot and every new one until it ended, then
 * compare and write them all. At 80,000 listed servers that passed the 12 GB it was given, and the
 * runs of 29, 30 and 31 December 2026 died with nearly every server read and nothing recorded.
 *
 * So each server is compared as it is read and written here, and only a line about it is kept.
 * The state directory is not touched until the run ends, when `finishCrawl` (run.ts) applies what
 * is here to it. That is the only way a run is recorded, so a run that died part-way is recorded
 * the same way: `pnpm crawl --finish` applies what it had saved, and the servers it had not got to
 * keep their previous reading, as they do when a run reaches its deadline.
 *
 * Beside the state directory and never in it: the state directory is what the workflow uploads and
 * commits, and beside it is on the same filesystem, so a snapshot is moved into place, not copied.
 *
 *   plan.json        what the run set out to read, and what was pinned when it began
 *   readings.ndjson  a line for each server read, in the order they were read
 *   corpus/          each new snapshot, laid out as the state's own corpus
 */
import { appendFileSync, closeSync, openSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { LockedMcpServer } from "../lock/types";
import { corpusFile, writeServerFile } from "./corpus";
import type { RecordEvent, ServerMeta } from "./records";
import type { CorpusStats } from "./registry";
import type { FailureStreak } from "./state";

const PLAN_FILE = "plan.json";
const READINGS_FILE = "readings.ndjson";

export interface RunPlan {
  version: 1;
  /** The run's `at`. */
  at: string;
  stateCommit?: string;
  stats: CorpusStats;
  targets: Array<{ name: string; registry?: ServerMeta }>;
  /** What was pinned when the run began, and the addresses each was read at. See `indexCorpus`. */
  pinned: Array<[name: string, remotes: string[]]>;
  unreadable: string[];
}

/** What came of reading one server. */
export type Reading =
  | { name: string; failure: FailureStreak["kind"] }
  | {
      name: string;
      /** `era/version`. */
      protocol: string;
      remotes: string[];
      /** What it was compared with: nothing pinned, a snapshot an older collector took, or its previous reading. */
      against: "nothing" | "older-collector" | "previous";
      /** What changed since the previous reading, when anything did. */
      event?: RecordEvent;
    };

export interface Progress {
  plan: RunPlan;
  readings: Reading[];
}

export class ProgressError extends Error {}

/** Where a run keeps its progress, for the state directory it will be applied to. */
export function progressDir(stateDir: string): string {
  return `${resolve(stateDir)}.progress`;
}

export interface ProgressWriter {
  /** Saves one server's reading, and its snapshot when it was captured. */
  record(reading: Reading, entry?: LockedMcpServer): Promise<void>;
  close(): void;
}

/** Starts a run's progress. Whatever an earlier run left there and nobody finished is dropped. */
export async function startProgress(stateDir: string, plan: RunPlan): Promise<ProgressWriter> {
  const dir = progressDir(stateDir);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, PLAN_FILE), JSON.stringify(plan), "utf8");
  const readings = openSync(join(dir, READINGS_FILE), "a");
  return {
    async record(reading, entry) {
      // The snapshot first: a line says its snapshot is there, and one with no line is not used.
      if (entry !== undefined) await writeServerFile(dir, reading.name, entry);
      // In one call that does not yield, so the servers being read at once cannot interleave lines.
      appendFileSync(readings, `${JSON.stringify(reading)}\n`, "utf8");
    },
    close: () => closeSync(readings),
  };
}

/** The progress beside a state directory, or nothing when no run left any. */
export async function readProgress(stateDir: string): Promise<Progress | undefined> {
  const dir = progressDir(stateDir);
  let plan: RunPlan;
  try {
    plan = JSON.parse(await readFile(join(dir, PLAN_FILE), "utf8")) as RunPlan;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ProgressError(`${join(dir, PLAN_FILE)} cannot be read: ${(error as Error).message}. The run stopped while starting, so there is nothing to finish.`);
  }
  if (plan.version !== 1) throw new ProgressError(`${join(dir, PLAN_FILE)} was written by another version of the crawl.`);

  // By name, so a server the registry listed twice is one reading: the last, whose snapshot is the one kept.
  const readings = new Map<string, Reading>();
  const text = await readFile(join(dir, READINGS_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const reading = JSON.parse(line) as Reading;
      readings.set(reading.name, reading);
    } catch {
      // The line being written when the run died. Its server was not read.
    }
  }
  return { plan, readings: [...readings.values()] };
}

/** Moves a run's new snapshot of a server into the corpus. Done already is done: a finish that was itself cut short is run again. */
export async function adoptSnapshot(stateDir: string, name: string): Promise<void> {
  const file = corpusFile(name);
  const to = join(stateDir, file);
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(join(progressDir(stateDir), file), to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && (await lstat(to).then((stat) => stat.isFile(), () => false))) return;
    throw error;
  }
}

export async function discardProgress(stateDir: string): Promise<void> {
  await rm(progressDir(stateDir), { recursive: true, force: true });
}
