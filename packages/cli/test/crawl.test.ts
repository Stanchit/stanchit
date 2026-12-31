/**
 * The crawl: the instrument for "how often does this actually happen". Its job is to produce a
 * number that is honest, so most of what is tested here is when it refuses to produce one.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfiguredServer } from "../src/config/types";
import { crawl, mapWithLimit, startOrder } from "../src/crawl/run";
import { MIN_SERVER_DAYS, renderMarkdown, summarize } from "../src/crawl/report";
import type { Corpus, CrawlTarget } from "../src/crawl/registry";
import type { History } from "../src/crawl/state";
import { CAPTURE_REVISION, PRUNE_AFTER_ABSENT_RUNS, readHistory, writeHistory } from "../src/crawl/state";
import { readLockfile } from "../src/lock/io";
import { corpusFile, readCorpus } from "../src/crawl/corpus";
import { isAuthFailure, UnreachableServerError } from "../src/mcp/types";
import { serverIn } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const DAY = 24 * 60 * 60 * 1_000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function stateDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mcp-crawl-"));
  dirs.push(path);
  return path;
}

function target(name: string, variant: string): ConfiguredServer {
  return {
    name,
    source: { client: "manual", file: "test" },
    transport: { type: "stdio", command: process.execPath, args: [SERVER], env: { STANCHIT_FIXTURE_VARIANT: variant } },
  };
}

function corpusOf(targets: CrawlTarget[], truncated = false): Corpus {
  return {
    targets,
    stats: { latest: targets.length, remote: targets.length, stdioOnly: 0, stdioSandboxed: 0, stdioUnsupported: 0, truncated },
  };
}

const UNREACHABLE: ConfiguredServer["transport"] = { type: "stdio", command: join(tmpdir(), "not-a-real-binary-xyz"), args: [], env: {} };

function broken(name: string): ConfiguredServer {
  return { name, source: { client: "manual", file: "test" }, transport: UNREACHABLE };
}

describe("isAuthFailure", () => {
  it("separates a credential wall from an outage", () => {
    expect(isAuthFailure(new UnreachableServerError("s", "HTTP 401 Unauthorized"))).toBe(true);
    expect(isAuthFailure(new UnreachableServerError("s", "invalid or missing MCP token"))).toBe(true);
    expect(isAuthFailure(new UnreachableServerError("s", "connect ECONNREFUSED"))).toBe(false);
    expect(isAuthFailure(new UnreachableServerError("s", "spawn ENOENT"))).toBe(false);
  });

  // A server's error message is the server's to write; this one held the audit for two minutes.
  it("reads a hostile megabyte of error text in well under a second", () => {
    const started = performance.now();
    expect(isAuthFailure(new UnreachableServerError("s", "invalid or missing ".repeat(65_000)))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("a crawl over time", () => {
  it(
    "baselines, then compares, then records drift",
    async () => {
      const state = await stateDir();

      const first = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0), timeoutMs: 20_000 });
      expect(first.run.outcomes).toMatchObject({ baseline: 1, stable: 0, drifted: 0 });
      expect([...first.events]).toEqual([]);

      const second = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + 40 * DAY), timeoutMs: 20_000 });
      expect(second.run.outcomes).toMatchObject({ baseline: 0, stable: 1, drifted: 0 });

      const third = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "drifted")]), now: new Date(T0 + 80 * DAY), timeoutMs: 20_000 });
      expect(third.run.outcomes).toMatchObject({ stable: 0, drifted: 1 });
      expect(third.run.driftedServers).toEqual(["alpha"]);
      expect(Object.keys(third.run.changeKinds)).toContain("tool.description.changed");

      const observation = third.history.servers["alpha"];
      expect(observation).toMatchObject({ comparisons: 2, driftEvents: 1 });
      expect(observation?.protocol).toBe("modern/2026-07-28");
    },
    120_000,
  );

  it(
    "does not report an unreachable server as a removal",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0), timeoutMs: 20_000 });

      const second = await crawl({ stateDir: state, corpus: corpusOf([broken("alpha")]), now: new Date(T0 + DAY), timeoutMs: 5_000 });

      // A server we could not reach is absent from the fresh snapshot. Diffing the whole corpus
      // would call that `server.removed` -- drift that says nothing about the server.
      expect([...second.events]).toEqual([]);
      expect(second.run.outcomes.unreachable).toBe(1);

      // And its pinned entry survives, so a transient outage does not discard the baseline.
      const lock = await readCorpus(state);
      expect(serverIn(lock, "alpha")?.tools?.length).toBeGreaterThan(0);
    },
    120_000,
  );

  it(
    "keeps the corpus in the product's own format, one lockfile per server",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base"), target("beta", "base")]), now: new Date(T0), timeoutMs: 20_000 });

      for (const name of ["alpha", "beta"]) {
        const text = await readFile(join(state, corpusFile(name)), "utf8");
        // No timestamps: a server that did not change must leave its file byte-for-byte alone.
        expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
        expect(Object.keys((await readLockfile(join(state, corpusFile(name)))).subjects)).toEqual([name]);
      }
      expect(Object.keys((await readCorpus(state)).subjects).sort()).toEqual(["alpha", "beta"]);
    },
    120_000,
  );

  it(
    "tries the other endpoints an entry advertises before calling the server unreachable",
    async () => {
      const state = await stateDir();
      // The shape of a registry entry that lists a dead SSE endpoint ahead of a working one.
      const withFallback: CrawlTarget = {
        ...broken("alpha"),
        alternates: [{ type: "stdio", command: process.execPath, args: [SERVER], env: { STANCHIT_FIXTURE_VARIANT: "base" } }],
      };

      const result = await crawl({ stateDir: state, corpus: corpusOf([withFallback]), now: new Date(T0), timeoutMs: 20_000 });

      expect(result.run.outcomes).toMatchObject({ baseline: 1, unreachable: 0 });
      const lock = await readCorpus(state);
      expect(serverIn(lock, "alpha")?.tools?.length).toBeGreaterThan(0);
    },
    120_000,
  );

  it(
    "counts consecutive failures, and forgets them on the next success",
    async () => {
      const state = await stateDir();

      await crawl({ stateDir: state, corpus: corpusOf([broken("alpha")]), now: new Date(T0), timeoutMs: 5_000 });
      const twice = await crawl({ stateDir: state, corpus: corpusOf([broken("alpha")]), now: new Date(T0 + DAY), timeoutMs: 5_000 });

      // A tally cannot tell a server that retired in March from one that blinked this morning.
      expect(twice.history.failures["alpha"]).toMatchObject({ consecutive: 2, kind: "unreachable" });

      const recovered = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + 2 * DAY), timeoutMs: 20_000 });
      expect(recovered.history.failures["alpha"]).toBeUndefined();
    },
    120_000,
  );

  it(
    "drops a delisted subject, but only after a week of absences",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0), timeoutMs: 20_000 });

      let last = await crawl({ stateDir: state, corpus: corpusOf([]), now: new Date(T0 + DAY) });
      for (let run = 2; run < PRUNE_AFTER_ABSENT_RUNS; run += 1) {
        last = await crawl({ stateDir: state, corpus: corpusOf([]), now: new Date(T0 + run * DAY) });
        expect(last.pruned).toEqual([]);
      }
      // Still pinned on the last run before the threshold: a short walk is not a delisting.
      expect(serverIn(await readCorpus(state), "alpha")).toBeDefined();
      expect(last.history.absent["alpha"]).toBe(PRUNE_AFTER_ABSENT_RUNS - 1);

      const final = await crawl({ stateDir: state, corpus: corpusOf([]), now: new Date(T0 + PRUNE_AFTER_ABSENT_RUNS * DAY) });
      expect(final.pruned).toEqual(["alpha"]);
      expect(serverIn(await readCorpus(state), "alpha")).toBeUndefined();

      // The observation survives the snapshot: it is the record the all-time rate is built from.
      expect(final.history.servers["alpha"]).toBeDefined();
    },
    120_000,
  );

  it(
    "prunes nothing on a truncated walk, where absence means the paging stopped",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0), timeoutMs: 20_000 });

      for (let run = 1; run <= PRUNE_AFTER_ABSENT_RUNS + 2; run += 1) {
        const result = await crawl({ stateDir: state, corpus: corpusOf([], true), now: new Date(T0 + run * DAY) });
        expect(result.pruned).toEqual([]);
      }

      expect(serverIn(await readCorpus(state), "alpha")).toBeDefined();
    },
    120_000,
  );
});

/*
 * Found when the crawl first kept its state: the corpus was seeded from a reading taken before
 * collector 0.8.0 recorded each tool's `execution`, and the next run reported 2,300 of 6,032
 * servers as drifted in a day. The instrument had changed, not the servers.
 */
describe("a baseline captured by an older collector", () => {
  /** Mark a server's pinned baseline as coming from capture revision 1. */
  async function fromOlderCollector(state: string, name: string): Promise<void> {
    const history = await readHistory(state);
    history.servers[name] = { ...history.servers[name]!, revision: 1 };
    await writeHistory(state, history);
  }

  it(
    "is re-baselined, not compared, so the collector changing is not counted as the server changing",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "v-desc")]), now: new Date(T0), timeoutMs: 20_000 });
      await fromOlderCollector(state, "alpha");

      const rebased = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + DAY), timeoutMs: 20_000 });
      expect([...rebased.events]).toEqual([]);
      expect(rebased.run.outcomes).toMatchObject({ rebaselined: 1, drifted: 0, stable: 0 });
      expect(rebased.history.servers["alpha"]).toMatchObject({ revision: CAPTURE_REVISION, comparisons: 0, driftEvents: 0 });

      // The next reading compares like with like again.
      const next = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + 2 * DAY), timeoutMs: 20_000 });
      expect(next.run.outcomes).toMatchObject({ stable: 1, rebaselined: 0 });
      expect(next.history.servers["alpha"]?.comparisons).toBe(1);
    },
    120_000,
  );

  it(
    "keeps the days it observed before the re-baseline, and does not count the gap across it",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0), timeoutMs: 20_000 });
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + DAY), timeoutMs: 20_000 });
      await fromOlderCollector(state, "alpha");

      // Five days pass with nothing compared, then a re-baseline.
      const rebased = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + 6 * DAY), timeoutMs: 20_000 });
      expect(summarize(rebased.history).serverDays).toBeCloseTo(1, 5);

      const after = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0 + 7 * DAY), timeoutMs: 20_000 });
      expect(summarize(after.history).serverDays).toBeCloseTo(2, 5);
      expect(renderMarkdown(rebased.history, summarize(rebased.history))).toMatch(/re-baselined after a collector change \(not compared\) \| 1 \|/);
    },
    120_000,
  );
});

describe("summarize", () => {
  const history = (servers: History["servers"], runs: History["runs"] = []): History => ({
    version: 1,
    runs,
    servers,
    failures: {},
    absent: {},
  });

  it("withholds a rate until enough observation has accumulated", () => {
    const thin = summarize(
      history({ a: { firstSeenAt: new Date(T0).toISOString(), lastCheckedAt: new Date(T0 + 60_000).toISOString(), comparisons: 1, driftEvents: 0 } }),
    );
    // Two runs a minute apart would otherwise yield a confident "0.00 per server-year".
    expect(thin.driftPerServerYear).toBeNull();
    expect(thin.serverDaysShortfall).toBeGreaterThan(0);
  });

  it("reports a rate once the window is wide enough", () => {
    const wide = summarize(
      history({
        a: { firstSeenAt: new Date(T0).toISOString(), lastCheckedAt: new Date(T0 + 365 * DAY).toISOString(), comparisons: 12, driftEvents: 3 },
      }),
    );
    expect(wide.serverDays).toBeCloseTo(365, 0);
    expect(wide.driftPerServerYear).toBeCloseTo(3, 1);
    expect(wide.driftPerComparison).toBeCloseTo(0.25, 2);
    expect(wide.serversEverDrifted).toBe(1);
  });

  it("gives the share that ever changed of the servers read twice, not of every server seen", () => {
    // The first full-registry run added servers read once: they could not have changed, so they must not dilute the share.
    const servers: History["servers"] = {
      old: { firstSeenAt: new Date(T0).toISOString(), lastCheckedAt: new Date(T0 + 365 * DAY).toISOString(), comparisons: 12, driftEvents: 3 },
      steady: { firstSeenAt: new Date(T0).toISOString(), lastCheckedAt: new Date(T0 + 365 * DAY).toISOString(), comparisons: 12, driftEvents: 0 },
    };
    for (let i = 0; i < 8; i += 1) servers[`new${i}`] = { firstSeenAt: new Date(T0 + 365 * DAY).toISOString(), lastCheckedAt: new Date(T0 + 365 * DAY).toISOString(), comparisons: 0, driftEvents: 0 };
    const stats = summarize(history(servers));
    expect(stats.serversEverSeen).toBe(10);
    expect(stats.serversCompared).toBe(2);
    expect(stats.serversEverDrifted).toBe(1);

    const text = renderMarkdown(history(servers), stats);
    expect(text).toContain("| Servers that ever changed | 1 of 2 (50.0%) |");
    expect(text).toContain("| Servers read only once so far (not compared yet) | 8 |");
  });

  it("sums observation across servers, so breadth substitutes for duration", () => {
    const servers: History["servers"] = {};
    for (let i = 0; i < MIN_SERVER_DAYS + 5; i += 1) {
      servers[`s${i}`] = { firstSeenAt: new Date(T0).toISOString(), lastCheckedAt: new Date(T0 + DAY).toISOString(), comparisons: 1, driftEvents: 0 };
    }
    expect(summarize(history(servers)).driftPerServerYear).toBe(0);
  });
});

describe("renderMarkdown", () => {
  const run = {
    at: new Date(T0).toISOString(),
    targets: 10,
    outcomes: { baseline: 0, stable: 8, drifted: 2, "auth-required": 3, unreachable: 1 },
    changeKinds: { "tool.description.changed": 2 },
    protocols: { "legacy/2025-11-25": 7, "modern/2026-07-28": 1 },
    corpus: { latest: 20, remote: 14, stdioOnly: 6, stdioSandboxed: 0, stdioUnsupported: 2, truncated: false },
    driftedServers: ["one", "two"],
  };

  const observed = (days: number, comparisons: number, driftEvents: number): History["servers"] => ({
    one: { firstSeenAt: new Date(T0).toISOString(), lastCheckedAt: new Date(T0 + days).toISOString(), comparisons, driftEvents },
  });

  it("says what it cannot measure, not just what it did", () => {
    const history: History = { version: 1, runs: [run], servers: observed(200 * DAY, 10, 2), failures: {}, absent: {} };
    const text = renderMarkdown(history, summarize(history));

    expect(text).toContain("remote servers only");
    expect(text).toContain("Required credentials");
    expect(text).toContain("stdio packages");
    expect(text).toContain("legacy/2025-11-25");
    expect(text).toMatch(/changes per server-year/i);
    // The entries no sandbox could express are a coverage gap, not a rounding error.
    expect(text).toContain("unpinned or not an npm package");
  });

  it("calls the rate a lower bound, because sampling cannot see a change that was reverted", () => {
    const history: History = { version: 1, runs: [run], servers: observed(200 * DAY, 10, 2), failures: {}, absent: {} };
    expect(renderMarkdown(history, summarize(history))).toContain("lower bounds");
  });

  it("separates a server that has been failing for weeks from one that failed once", () => {
    const history: History = {
      version: 1,
      runs: [run],
      servers: observed(200 * DAY, 10, 2),
      failures: {
        gone: { consecutive: 9, kind: "unreachable", firstFailedAt: new Date(T0).toISOString(), lastFailedAt: new Date(T0 + 9 * DAY).toISOString() },
        blinked: { consecutive: 1, kind: "unreachable", firstFailedAt: new Date(T0).toISOString(), lastFailedAt: new Date(T0).toISOString() },
      },
      absent: {},
    };
    const stats = summarize(history);

    expect(stats.failing).toEqual({ persistent: 1, transient: 1 });
    expect(renderMarkdown(history, stats)).toMatch(/treated as gone/);
  });

  it("says when the registry walk stopped early, so the counts are not read as the whole registry", () => {
    const history: History = {
      version: 1,
      runs: [{ ...run, corpus: { ...run.corpus, truncated: true } }],
      servers: observed(200 * DAY, 10, 2),
      failures: {},
      absent: {},
    };
    expect(renderMarkdown(history, summarize(history))).toContain("stopped at the paging cap");
  });

  it("refuses to print a rate it cannot support", () => {
    const history: History = { version: 1, runs: [run], servers: observed(60_000, 1, 0), failures: {}, absent: {} };
    const text = renderMarkdown(history, summarize(history));
    expect(text).toContain("Not enough observation time yet");
    expect(text).not.toMatch(/changes per server-year/i);
  });
});

describe("the order servers are started in", () => {
  const hostOf = (name: string): string | undefined => (name.startsWith("a") ? "a.example" : undefined);

  it("spreads one host's servers through the pass instead of leaving them in a row", () => {
    // As the registry lists them: one operator's servers together, in the middle of the names.
    const names = [
      ...Array.from({ length: 40 }, (_, i) => `m${String(i).padStart(2, "0")}`),
      ...Array.from({ length: 20 }, (_, i) => `a${String(i).padStart(2, "0")}`),
      ...Array.from({ length: 40 }, (_, i) => `z${String(i).padStart(2, "0")}`),
    ];
    const order = startOrder(names, hostOf).map((index) => names[index] as string);

    expect([...order].sort()).toEqual([...names].sort());
    const positions = order.flatMap((name, position) => (name.startsWith("a") ? [position] : []));
    const gaps = positions.slice(1).map((position, i) => position - (positions[i] as number));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(4);
    // Each group keeps its own order.
    expect(order.filter((name) => name.startsWith("a"))).toEqual(names.filter((name) => name.startsWith("a")));
    expect(order.filter((name) => !name.startsWith("a"))).toEqual(names.filter((name) => !name.startsWith("a")));
  });

  it("does not hold every worker back while one waits for a busy host", async () => {
    const names = ["a1", "a2", "a3", "b", "c", "d"];
    const started = new Map<string, number>();
    const t0 = Date.now();
    const results = await mapWithLimit(names, 3, 10, 400, hostOf, async (name) => {
      started.set(name, Date.now() - t0);
      return name.toUpperCase();
    });

    expect(results).toEqual(["A1", "A2", "A3", "B", "C", "D"]);
    // The host's own turns stay a gap apart.
    const turns = ["a1", "a2", "a3"].map((name) => started.get(name) as number).sort((x, y) => x - y);
    expect((turns[1] as number) - (turns[0] as number)).toBeGreaterThanOrEqual(390);
    expect((turns[2] as number) - (turns[1] as number)).toBeGreaterThanOrEqual(390);
    // Everything else starts at once, not after the host's last turn.
    for (const name of ["b", "c", "d"]) expect(started.get(name)).toBeLessThan(250);
  });
});

describe("a crawl with a deadline", () => {
  const none = (): undefined => undefined;

  it("starts nothing once the deadline has passed, and leaves those results empty", async () => {
    const started: string[] = [];
    const results = await mapWithLimit(["a", "b", "c"], 2, 0, 0, none, async (name) => {
      started.push(name);
      return name;
    }, { until: Date.now() - 1 });

    expect(started).toEqual([]);
    expect(results).toEqual([undefined, undefined, undefined]);
  });

  it("reads to the end what it started, and starts nothing after the deadline", async () => {
    const t0 = Date.now();
    const results = await mapWithLimit(["a", "b", "c", "d"], 1, 0, 0, none, async (name) => {
      await new Promise((done) => setTimeout(done, 200));
      return name;
    }, { until: t0 + 300 });

    // Started at about 0 and 200 ms; the third would start at about 400, past the deadline.
    expect(results).toEqual(["a", "b", undefined, undefined]);
  });

  it("begins where it is told in the start order, and wraps round", async () => {
    const started: string[] = [];
    await mapWithLimit(["a", "b", "c", "d"], 1, 0, 0, none, async (name) => {
      started.push(name);
      return name;
    }, { startAt: 0.5 });

    expect(started).toEqual(["c", "d", "a", "b"]);
  });

  it(
    "keeps a server it did not reach as it was, neither read nor failing",
    async () => {
      const state = await stateDir();
      await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "base")]), now: new Date(T0), timeoutMs: 20_000 });
      const before = (await readHistory(state)).servers["alpha"];

      const cut = await crawl({ stateDir: state, corpus: corpusOf([target("alpha", "drifted")]), now: new Date(T0 + 40 * DAY), timeoutMs: 20_000, deadline: Date.now() - 1 });

      expect(cut.run.notReached).toBe(1);
      expect(cut.run.outcomes).toMatchObject({ baseline: 0, stable: 0, drifted: 0, unreachable: 0, "auth-required": 0 });
      expect([...cut.events]).toEqual([]);
      expect(cut.history.servers["alpha"]).toEqual(before);
      expect(cut.history.failures["alpha"]).toBeUndefined();
      expect(Object.keys((await readCorpus(state)).subjects)).toEqual(["alpha"]);
      expect(renderMarkdown(cut.history, summarize(cut.history))).toContain("1 server(s) not read");
    },
    120_000,
  );
});
