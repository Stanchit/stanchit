/**
 * A crawl that dies part-way, and what it had read being recorded all the same.
 *
 * The runs of 29, 30 and 31 December 2026 each read nearly all of about 80,000 servers over two
 * hours, ran out of memory at the end, and recorded nothing: a day missing from every server's
 * history, which nothing can go back and measure.
 */
import { spawnSync } from "node:child_process";
import { appendFile, cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { corpusFile, indexCorpus, readCorpus, writeCorpus } from "../src/crawl/corpus";
import { adoptSnapshot, progressDir, ProgressError, readProgress } from "../src/crawl/progress";
import type { Records } from "../src/crawl/records";
import { RECORDS_FILE } from "../src/crawl/records";
import type { Corpus, CrawlTarget } from "../src/crawl/registry";
import { crawl, finishCrawl } from "../src/crawl/run";
import { HISTORY_FILE, HistoryError, readHistory } from "../src/crawl/state";
import { buildLockedServer } from "../src/lock/build";
import { configured, http, surface } from "./helpers";

const CRAWL = fileURLToPath(new URL("../src/scripts/crawl.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");
const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const day = (n: number): Date => new Date(Date.parse("2026-01-01T00:00:00.000Z") + n * 86_400_000);
const NAMES = ["ns.example/a", "ns.example/b", "ns.example/c", "ns.example/d"];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** A state directory inside a directory of its own, so the progress beside it goes with it. */
async function stateDir(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "stanchit-progress-"));
  dirs.push(parent);
  return join(parent, "state");
}

function target(name: string, variant: string): CrawlTarget {
  return {
    name,
    source: { client: "manual", file: "test" },
    transport: { type: "stdio", command: process.execPath, args: [SERVER], env: { STANCHIT_FIXTURE_VARIANT: variant } },
  };
}

function corpusOf(targets: CrawlTarget[]): Corpus {
  return { targets, stats: { latest: targets.length, remote: targets.length, stdioOnly: 0, stdioSandboxed: 0, stdioUnsupported: 0, truncated: false } };
}

/** Everything in a directory, by path, as text. */
async function contents(dir: string): Promise<Record<string, string>> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(await Promise.all(files.sort().map(async (file) => [file.slice(dir.length + 1), await readFile(file, "utf8")] as const)));
}

const there = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** Runs a crawl of every name, all drifted, that dies once `after` servers are read. Which ones those were. */
async function dieAfter(state: string, after: number, at: Date): Promise<string[]> {
  const read: string[] = [];
  const dying = crawl({
    stateDir: state,
    corpus: corpusOf(NAMES.map((name) => target(name, "drifted"))),
    now: at,
    concurrency: 1,
    onProgress: (_done, _total, name) => {
      read.push(name);
      if (read.length === after) throw new Error("killed");
    },
  });
  await expect(dying).rejects.toThrow("killed");
  return read;
}

describe("a crawl that dies part-way", () => {
  it(
    "leaves the state as it was, and is recorded from what it had read",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf(NAMES.map((name) => target(name, "base"))), now: day(0) });
      const before = await contents(state);
      expect(await there(progressDir(state))).toBe(false);

      const read = await dieAfter(state, 2, day(1));
      const missed = NAMES.filter((name) => !read.includes(name));
      expect(missed).toHaveLength(2);
      expect(await contents(state)).toEqual(before);

      const result = await finishCrawl(state, { now: day(1) });
      expect(result.run).toMatchObject({ at: day(1).toISOString(), targets: 4, notReached: 2, driftedServers: [...read].sort() });
      expect(result.run.outcomes).toMatchObject({ drifted: 2, stable: 0, baseline: 0, unreachable: 0 });
      expect(await there(progressDir(state))).toBe(false);

      const after = await contents(state);
      const history = await readHistory(state);
      const records = JSON.parse(await readFile(join(state, RECORDS_FILE), "utf8")) as Records;
      expect(history.runs.map((run) => run.at)).toEqual([day(0), day(1)].map((at) => at.toISOString()));
      for (const name of read) {
        expect(after[corpusFile(name)]).not.toBe(before[corpusFile(name)]);
        expect(history.servers[name]).toMatchObject({ comparisons: 1, driftEvents: 1, lastCheckedAt: day(1).toISOString() });
        expect(records.servers[name]?.events.map((event) => event.at)).toEqual([day(1).toISOString()]);
      }
      // Not read is not failing, and not unchanged either: nothing is said about these.
      for (const name of missed) {
        expect(after[corpusFile(name)]).toBe(before[corpusFile(name)]);
        expect(history.servers[name]).toMatchObject({ comparisons: 0, driftEvents: 0, lastCheckedAt: day(0).toISOString() });
        expect(history.failures[name]).toBeUndefined();
        expect(records.servers[name]?.events).toEqual([]);
      }

      // The next run finds the change in the servers that were missed, and only in those.
      const next = await crawl({ stateDir: state, corpus: corpusOf(NAMES.map((name) => target(name, "drifted"))), now: day(2) });
      expect(next.run).toMatchObject({ driftedServers: [...missed].sort(), outcomes: { drifted: 2, stable: 2 } });
      expect(next.run.notReached).toBeUndefined();
    },
    120_000,
  );

  it(
    "does not count a server whose line the crash cut short",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf(NAMES.map((name) => target(name, "base"))), now: day(0) });
      const read = await dieAfter(state, 1, day(1));
      await appendFile(join(progressDir(state), "readings.ndjson"), `{"name":"${NAMES.find((name) => !read.includes(name))}","protocol":"mod`);

      const result = await finishCrawl(state, { now: day(1) });
      expect(result.run).toMatchObject({ driftedServers: read, notReached: 3 });
    },
    60_000,
  );

  it(
    "finishes a finish that was itself cut short, and counts nothing twice",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf(NAMES.map((name) => target(name, "base"))), now: day(0) });
      // One of the files cannot be read, so its new snapshot replaces a file listed for removal.
      await writeFile(join(state, corpusFile(NAMES[0]!)), "{ not json");
      const read = await dieAfter(state, 4, day(1));
      expect(read).toHaveLength(4);
      const saved = `${progressDir(state)}.copy`;
      await cp(progressDir(state), saved, { recursive: true });

      // Stopped after moving some of the snapshots, before the history said the run happened.
      await adoptSnapshot(state, NAMES[0]!);
      await adoptSnapshot(state, NAMES[1]!);
      const result = await finishCrawl(state, { now: day(1) });
      expect(result.run.outcomes).toMatchObject({ baseline: 1, drifted: 3 });
      expect(result.unreadable).toEqual([corpusFile(NAMES[0]!)]);
      expect(Object.keys((await readCorpus(state)).subjects).sort()).toEqual(NAMES);

      // The same progress a second time is refused: the history already has that run.
      const after = await contents(state);
      await cp(saved, progressDir(state), { recursive: true });
      await expect(finishCrawl(state, { now: day(1) })).rejects.toThrow(/already recorded/);
      expect(await contents(state)).toEqual(after);
    },
    120_000,
  );

  it(
    "is recorded by `pnpm crawl --finish`, which is what the workflow runs",
    async () => {
      const state = await stateDir();
      const finish = () => spawnSync(process.execPath, ["--import", TSX, CRAWL, "--finish", "--state", state], { encoding: "utf8", cwd: dirname(state) });
      expect(finish()).toMatchObject({ status: 2, stderr: expect.stringContaining("no run left anything to finish") as string });

      await dieAfter(state, 3, day(0));
      const result = finish();
      expect(result.stderr).toContain("report → ");
      expect(result).toMatchObject({ status: 0, stdout: expect.stringMatching(/Recorded the run of 2026-01-01T00:00:00\.000Z, which stopped before it ended[^]*1 not read before it stopped[^]*Peak memory: \d+ MB/) as string });
      // What the commit job requires of the state, and nothing beside it.
      expect((await readdir(state)).sort()).toEqual(["corpus", "drift-report.json", "drift-report.md", "history.json", "records.json"]);
    },
    60_000,
  );

  it("says so when there is nothing to finish", async () => {
    await expect(finishCrawl(await stateDir())).rejects.toBeInstanceOf(ProgressError);
  });

  it(
    "starts clean over what an earlier run left and nobody finished",
    async () => {
      const state = await stateDir();
      await dieAfter(state, 2, day(0));
      const result = await crawl({ stateDir: state, corpus: corpusOf([target(NAMES[0]!, "base")]), now: day(1) });
      expect(result.run).toMatchObject({ targets: 1, outcomes: { baseline: 1 } });
      expect(result.history.runs).toHaveLength(1);
      expect(Object.keys((await readCorpus(state)).subjects)).toEqual([NAMES[0]]);
      expect(await readProgress(state)).toBeUndefined();
    },
    60_000,
  );
});

describe("the state a crawl starts from", () => {
  // Read as empty, a history cut short by a crash would have been replaced by a history of one run.
  it("stops the run when the history is there and cannot be read", async () => {
    const state = await stateDir();
    await crawl({ stateDir: state, corpus: corpusOf([]), now: day(0) });
    for (const broken of ['{"version":1,"runs":[', "null", '{"version":2,"runs":[],"servers":{}}']) {
      await writeFile(join(state, HISTORY_FILE), broken);
      await expect(crawl({ stateDir: state, corpus: corpusOf([target(NAMES[0]!, "base")]), now: day(1) })).rejects.toBeInstanceOf(HistoryError);
      expect(await readFile(join(state, HISTORY_FILE), "utf8")).toBe(broken);
    }
    expect(await there(progressDir(state))).toBe(false);
  });

  it(
    "lists what is pinned without its snapshots, and what cannot be read",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf(NAMES.map((name) => target(name, "base"))), now: day(0) });
      const { subjects } = await readCorpus(state);
      const remote = buildLockedServer(configured(NAMES[1]!, http("https://b.example.com/mcp")), surface());
      await writeCorpus(state, { ...subjects, [NAMES[1]!]: remote });
      await writeFile(join(state, corpusFile(NAMES[3]!)), "{ not json");

      const index = await indexCorpus(state);
      expect([...index.pinned].sort()).toEqual([
        [NAMES[0], []],
        [NAMES[1], ["https://b.example.com/mcp"]],
        [NAMES[2], []],
      ]);
      expect(index.unreadable).toEqual([corpusFile(NAMES[3]!)]);
    },
    60_000,
  );
});
