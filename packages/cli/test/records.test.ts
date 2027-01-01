/**
 * The change record (records.json): what the control plane reads about each public server, built
 * by the crawl run by run and rebuilt once from the state branch's history. Every output here is
 * checked against the contract's shape, because the control plane is built against that shape and
 * refuses anything else.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ConfiguredServer } from "../src/config/types";
import { BackfillError, backfillRecords, git } from "../src/crawl/backfill";
import { corpusFile, writeCorpus } from "../src/crawl/corpus";
import type { Records } from "../src/crawl/records";
import {
  cleanUrl,
  eventFrom,
  MAX_EVENT_MEMBERS,
  MAX_MEMBER_LENGTH,
  readRecords,
  recordableName,
  RECORDS_FILE,
  recordRun,
  RecordsError,
  serializeRecords,
  writeRecords,
} from "../src/crawl/records";
import type { Corpus, CrawlTarget } from "../src/crawl/registry";
import { parseRegistryPage, registryMeta } from "../src/crawl/registry";
import { crawl } from "../src/crawl/run";
import { diffLockfiles } from "../src/diff";
import { readLockfile } from "../src/lock/io";
import type { History, RunRecord } from "../src/crawl/state";
import { CAPTURE_REVISION, emptyHistory, readHistory, writeHistory } from "../src/crawl/state";
import { CHANGE_KINDS, type Change } from "../src/diff/types";
import { buildLockedServer } from "../src/lock/build";
import type { LockedSubject } from "../src/lock/types";
import { configured, http, makeTool } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const DAY = 24 * 60 * 60 * 1_000;
const T0 = Date.parse("2026-11-11T12:00:00.000Z");
const at = (day: number): string => new Date(T0 + day * DAY).toISOString();

// The contract (records-contract.md), as the control plane will read it.
const iso = z.iso.datetime();
const count = z.number().int().nonnegative();
const eventSchema = z.strictObject({
  at: iso,
  high: count,
  medium: count,
  low: count,
  kinds: z.partialRecord(z.enum(CHANGE_KINDS), z.number().int().positive()),
  members: z.array(z.string().min(1).max(MAX_MEMBER_LENGTH * 2)).max(MAX_EVENT_MEMBERS),
});
const serverSchema = z.strictObject({
  namespace: z.string().min(1),
  remotes: z.array(z.string().regex(/^https?:\/\//)),
  packages: z.array(z.strictObject({ ecosystem: z.enum(["npm", "pypi", "oci"]), name: z.string().min(1), version: z.string().min(1) })),
  repository: z.string().regex(/^https?:\/\//).nullable(),
  websiteUrl: z.string().regex(/^https?:\/\//).nullable(),
  firstSeenAt: iso,
  lastCheckedAt: iso,
  comparisons: count,
  driftEvents: count,
  failing: z.strictObject({ kind: z.enum(["auth-required", "unreachable"]), since: iso, consecutive: z.number().int().positive() }).nullable(),
  events: z.array(eventSchema),
});
const recordsSchema = z.strictObject({
  version: z.literal(1),
  generatedAt: iso,
  source: z.literal("https://github.com/Stanchit/stanchit/tree/crawl-state"),
  runs: z.array(z.strictObject({ at: iso, commit: z.string().regex(/^[0-9a-f]{40}$/).nullable() })),
  servers: z.record(z.string().min(1).max(256), serverSchema),
});

/** Parsed from the file as written, so the serialization is what is checked, not the object. */
async function recordsOnDisk(state: string): Promise<z.infer<typeof recordsSchema>> {
  return recordsSchema.parse(JSON.parse(await readFile(join(state, RECORDS_FILE), "utf8")));
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(path);
  return path;
}

function target(name: string, variant: string, registry?: CrawlTarget["registry"]): CrawlTarget {
  return {
    name,
    source: { client: "manual", file: "test" },
    transport: { type: "stdio", command: process.execPath, args: [SERVER], env: { STANCHIT_FIXTURE_VARIANT: variant } },
    ...(registry === undefined ? {} : { registry }),
  };
}

function broken(name: string): ConfiguredServer {
  return { name, source: { client: "manual", file: "test" }, transport: { type: "stdio", command: join(tmpdir(), "not-a-real-binary-xyz"), args: [], env: {} } };
}

function corpusOf(targets: CrawlTarget[]): Corpus {
  return { targets, stats: { latest: targets.length, remote: targets.length, stdioOnly: 0, stdioSandboxed: 0, stdioUnsupported: 0, truncated: false } };
}

/** A commit id, made at run time rather than written out. */
const fakeCommit = (seed: string): string => Array.from({ length: 40 }, (_, index) => "0123456789abcdef"[(seed.charCodeAt(index % seed.length) + index) % 16]).join("");

describe("each run's events", () => {
  it(
    "records a drift and nothing for a baseline, a stable reading, a re-baseline or an unreachable server",
    async () => {
      const state = await tempDir("stanchit-records-");
      const meta = {
        remotes: ["https://alpha.example.com/mcp"],
        packages: [{ ecosystem: "npm" as const, name: "@example/alpha", version: "1.2.3" }],
        repository: "https://github.com/example/alpha",
        websiteUrl: "https://alpha.example.com/",
      };

      // Baseline: a record, no event.
      const first = await crawl({ stateDir: state, corpus: corpusOf([target("ns.example/alpha", "base", meta), target("ns.example/beta", "base"), target("ns.example/gamma", "base")]), now: new Date(at(0)) });
      let records = await recordsOnDisk(state);
      expect(records.runs).toEqual([{ at: at(0), commit: null }]);
      expect(records.servers["ns.example/alpha"]).toEqual({
        namespace: "ns.example",
        ...meta,
        firstSeenAt: at(0),
        lastCheckedAt: at(0),
        comparisons: 0,
        driftEvents: 0,
        failing: null,
        events: [],
      });
      expect(first.records.servers["ns.example/beta"]?.events).toEqual([]);

      // Stable: compared, no event. The commit that held the first run is named by the second.
      const commit = fakeCommit("first-run");
      await crawl({ stateDir: state, corpus: corpusOf([target("ns.example/alpha", "base", meta), target("ns.example/beta", "base"), target("ns.example/gamma", "base")]), now: new Date(at(1)), stateCommit: commit });
      records = await recordsOnDisk(state);
      expect(records.runs).toEqual([{ at: at(0), commit }, { at: at(1), commit: null }]);
      expect(records.servers["ns.example/alpha"]).toMatchObject({ comparisons: 1, driftEvents: 0, events: [] });

      // alpha drifts; beta's baseline is from an older collector, so it is re-baselined; gamma cannot be reached.
      const history = await readHistory(state);
      history.servers["ns.example/beta"] = { ...history.servers["ns.example/beta"]!, revision: CAPTURE_REVISION - 1 };
      await writeHistory(state, history);
      const before = await readLockfile(join(state, corpusFile("ns.example/alpha")));
      const third = await crawl({ stateDir: state, corpus: corpusOf([target("ns.example/alpha", "drifted", meta), target("ns.example/beta", "drifted"), broken("ns.example/gamma")]), now: new Date(at(2)), timeoutMs: 5_000 });
      expect(third.run.outcomes).toMatchObject({ drifted: 1, rebaselined: 1, unreachable: 1 });

      records = await recordsOnDisk(state);
      const alpha = records.servers["ns.example/alpha"]!;
      expect(alpha.driftEvents).toBe(1);
      expect(alpha.events).toHaveLength(1);
      const [event] = alpha.events;
      // The same two snapshots, compared here: the event is all of what changed and nothing else.
      const own = diffLockfiles(before, await readLockfile(join(state, corpusFile("ns.example/alpha"))));
      expect(event).toMatchObject({ at: at(2) });
      expect(event!.high + event!.medium + event!.low).toBe(own.length);
      expect(Object.values(event!.kinds).reduce((sum, n) => sum + n, 0)).toBe(own.length);
      expect(event!.kinds["tool.description.changed"]).toBeGreaterThan(0);
      expect(event!.members).toEqual([...new Set(own.flatMap((change) => (change.member === undefined ? [] : [change.member])))].sort().slice(0, MAX_EVENT_MEMBERS));

      expect(records.servers["ns.example/beta"]).toMatchObject({ comparisons: 1, driftEvents: 0, events: [] });
      expect(records.servers["ns.example/gamma"]).toMatchObject({ events: [], failing: { kind: "unreachable", since: at(2), consecutive: 1 } });
      // Never listed with registry metadata: nothing invented for it.
      expect(records.servers["ns.example/gamma"]).toMatchObject({ packages: [], repository: null, websiteUrl: null, remotes: [] });
    },
    180_000,
  );

  it(
    "keeps the record of a server the corpus no longer holds, and the events from before",
    async () => {
      const state = await tempDir("stanchit-records-");
      const earlier: Records = {
        version: 1,
        generatedAt: at(0),
        source: "https://github.com/Stanchit/stanchit/tree/crawl-state",
        runs: [{ at: at(0), commit: fakeCommit("seed") }],
        servers: {},
      };
      await crawl({ stateDir: state, corpus: corpusOf([target("ns.example/alpha", "base")]), now: new Date(at(0)) });
      const records = recordsSchema.parse(JSON.parse(await readFile(join(state, RECORDS_FILE), "utf8")));
      const kept = { ...records.servers["ns.example/alpha"]!, events: [{ at: at(0), high: 1, medium: 0, low: 0, kinds: { "tool.added": 1 }, members: ["a"] }] };
      await writeRecords(join(state, RECORDS_FILE), { ...earlier, servers: { "ns.example/alpha": kept } });

      // Delisted: the walk no longer lists it.
      await crawl({ stateDir: state, corpus: corpusOf([]), now: new Date(at(1)) });
      const after = await recordsOnDisk(state);
      expect(after.runs[0]).toEqual({ at: at(0), commit: fakeCommit("seed") });
      expect(after.servers["ns.example/alpha"]?.events).toEqual(kept.events);
    },
    120_000,
  );

  it("stops a run before it starts when the record on disk cannot be read", async () => {
    const state = await tempDir("stanchit-records-");
    await writeFile(join(state, RECORDS_FILE), "{ not json");
    const started = performance.now();
    await expect(crawl({ stateDir: state, corpus: corpusOf([target("ns.example/alpha", "base")]), now: new Date(at(0)) })).rejects.toBeInstanceOf(RecordsError);
    // Rejected before any server was dialled.
    expect(performance.now() - started).toBeLessThan(5_000);
    await writeFile(join(state, RECORDS_FILE), JSON.stringify({ version: 2, runs: [], servers: {} }));
    await expect(readRecords(state)).rejects.toBeInstanceOf(RecordsError);
  });
});

describe("hostile text", () => {
  const change = (member: string, kind: Change["kind"] = "tool.description.changed"): Change => ({ kind, severity: "high", server: "s", member, summary: "x" });

  it("bounds member names and strips what could move a cursor or reorder a line", () => {
    const huge = `\u202Eevil\u0007\n${"x".repeat(200_000)}`;
    const event = eventFrom(at(0), [change(huge), change("\u200B\u0000")]);
    expect(event.members).toHaveLength(1);
    expect(Array.from(event.members[0]!)).toHaveLength(MAX_MEMBER_LENGTH);
    expect(event.members[0]).toMatch(/^evilx+$/);
  });

  it("keeps at most twenty members, sorted, and counts every change", () => {
    const changes = Array.from({ length: 50 }, (_, index) => change(`tool-${String(index).padStart(2, "0")}`));
    const event = eventFrom(at(0), changes);
    expect(event.members).toEqual(changes.slice(0, MAX_EVENT_MEMBERS).map((c) => c.member));
    expect(event.high).toBe(50);
    expect(event.kinds).toEqual({ "tool.description.changed": 50 });
  });

  it("gives no record to a name that is huge or not printable, and survives `__proto__`", () => {
    expect(recordableName("x".repeat(10_000))).toBe(false);
    expect(recordableName("ns.example/a\nb")).toBe(false);
    expect(recordableName("ns.example/\u202Eb")).toBe(false);
    const history: History = emptyHistory();
    const observation = { firstSeenAt: at(0), lastCheckedAt: at(0), comparisons: 0, driftEvents: 0 };
    for (const name of ["x".repeat(10_000), "ns/a\u0000", "__proto__", "ns.example/ok"]) Object.defineProperty(history.servers, name, { value: observation, enumerable: true });
    const records = recordRun(undefined, { history, events: new Map(), meta: new Map(), lockedRemotes: () => [], now: new Date(at(0)) });
    expect(Object.keys(records.servers).sort()).toEqual(["__proto__", "ns.example/ok"]);
    const text = serializeRecords(records);
    recordsSchema.parse(JSON.parse(text));
    expect(Object.hasOwn((JSON.parse(text) as Records).servers, "__proto__")).toBe(true);
  });

  it("takes an address only if it is http(s), as the lock would write it", () => {
    expect(cleanUrl("https://user:pw@example.com/mcp?key=abc#x")).toBe("https://example.com/mcp");
    expect(cleanUrl("javascript:alert(1)")).toBeNull();
    expect(cleanUrl(`https://example.com/${"a".repeat(5_000)}`)).toBeNull();
    expect(cleanUrl("https://example.com/\u0007")).toBeNull();
    expect(cleanUrl("https://exa mple.com/")).toBeNull();
    expect(cleanUrl(42)).toBeNull();
  });
});

describe("the registry entry's metadata", () => {
  const page = (server: Record<string, unknown>): unknown => ({
    servers: [{ server: { name: "io.example/one", version: "2.0.0", ...server }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } } }],
    metadata: {},
  });
  const metaOf = (server: Record<string, unknown>) => registryMeta(parseRegistryPage(page(server)).servers[0]!.server);

  it("keeps the repository, the website, the packages and the addresses", () => {
    const secret = ["sk", "live", "x".repeat(24)].join("_");
    expect(
      metaOf({
        repository: { url: "https://github.com/example/one", source: "github" },
        websiteUrl: "https://example.com/one",
        remotes: [
          { type: "streamable-http", url: `https://mcp.example.com/mcp?api_key=${secret}` },
          { type: "sse", url: "https://mcp.example.com/sse" },
          { type: "sse", url: "https://mcp.example.com/sse" },
        ],
        packages: [
          { registryType: "npm", identifier: "@example/one", version: "1.0.0" },
          { registryType: "pypi", identifier: "example-one" },
          { registryType: "nuget", identifier: "Example.One", version: "1.0.0" },
        ],
      }),
    ).toEqual({
      remotes: ["https://mcp.example.com/mcp", "https://mcp.example.com/sse"],
      packages: [
        { ecosystem: "npm", name: "@example/one", version: "1.0.0" },
        { ecosystem: "pypi", name: "example-one", version: "2.0.0" },
      ],
      repository: "https://github.com/example/one",
      websiteUrl: "https://example.com/one",
    });
  });

  it("drops a field that is hostile or malformed without refusing the page", () => {
    const meta = metaOf({
      repository: "https://github.com/not/an-object",
      websiteUrl: `https://example.com/${"a".repeat(100_000)}`,
      remotes: Array.from({ length: 40 }, (_, index) => ({ type: "streamable-http", url: `https://h${index}.example.com/mcp` })),
      packages: [
        { registryType: "npm", identifier: "evil\u202Ename", version: "1.0.0" },
        { registryType: "npm", identifier: "ok", version: "x".repeat(1_000) },
      ],
    });
    expect(meta).toMatchObject({ repository: null, websiteUrl: null, packages: [] });
    expect(meta.remotes).toHaveLength(16);
    expect(metaOf({ repository: { url: 42 }, websiteUrl: ["x"] })).toMatchObject({ repository: null, websiteUrl: null });
  });
});

describe("the backfill", () => {
  const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  const run = (repo: string, ...args: string[]): string => execFileSync("git", ["-C", repo, ...GIT, ...args], { encoding: "utf8" });

  function server(name: string, description: string, extra = false): LockedSubject {
    return buildLockedServer(configured(name, http(`https://${name.replace(/\W/g, "-")}.example.com/mcp`)), {
      protocol: { era: "modern", version: "2026-07-28" },
      serverInfo: { name, version: "1.0.0" },
      tools: [makeTool({ name: "read_file", description }), ...(extra ? [makeTool({ name: "write_file", description: "Writes." })] : [])],
      resources: [],
      resourceTemplates: [],
      prompts: [],
    });
  }

  function runRecord(day: number, driftedServers: string[]): RunRecord {
    return {
      at: at(day),
      targets: 4,
      outcomes: { baseline: 0, stable: 0, drifted: driftedServers.length, rebaselined: 0, "auth-required": 0, unreachable: 0 },
      changeKinds: {},
      protocols: {},
      corpus: { latest: 4, remote: 4, stdioOnly: 0, stdioSandboxed: 0, stdioUnsupported: 0, truncated: false },
      driftedServers,
    };
  }

  /** The state branch as a run leaves it: the corpus, and history.json with the runs so far. */
  async function commitState(repo: string, message: string, subjects: Record<string, LockedSubject>, history: History): Promise<string> {
    await writeCorpus(repo, subjects);
    await writeHistory(repo, history);
    run(repo, "add", "-A");
    run(repo, "commit", "-q", "--allow-empty", "-m", message);
    return run(repo, "rev-parse", "HEAD").trim();
  }

  it(
    "rebuilds each run's events from the branch, leaving out baselines, re-baselines and unreachable runs, and says what a missing commit cost",
    async () => {
      const repo = await tempDir("stanchit-backfill-");
      run(repo, "init", "-q", "-b", "crawl-state");

      const observed = (first: number, last: number, comparisons: number, driftEvents: number, extra: Partial<History["servers"][string]> = {}) => ({
        firstSeenAt: at(first),
        lastCheckedAt: at(last),
        comparisons,
        driftEvents,
        revision: CAPTURE_REVISION,
        ...extra,
      });

      // Run 0: alpha, beta (read by an older collector), gamma and epsilon are baselined.
      const runs = [runRecord(0, [])];
      let history: History = {
        version: 1,
        runs: [...runs],
        servers: {
          alpha: observed(0, 0, 0, 0),
          beta: observed(0, 0, 0, 0, { revision: 1 }),
          gamma: observed(0, 0, 0, 0),
          epsilon: observed(0, 0, 0, 0),
        },
        failures: {},
        absent: {},
      };
      const subjects: Record<string, LockedSubject> = { alpha: server("alpha", "v0"), beta: server("beta", "v0"), gamma: server("gamma", "v0"), epsilon: server("epsilon", "v0") };
      const c0 = await commitState(repo, "crawl: day 0 (seeded)", subjects, history);

      // Run 1: delta is new; nothing else moves. Committed, then corrected in a second commit holding the same run.
      runs.push(runRecord(1, []));
      subjects["delta"] = server("delta", "v0");
      history = { ...history, runs: [...runs], servers: { ...history.servers, delta: observed(1, 1, 0, 0), alpha: observed(0, 1, 1, 0) } };
      const c1 = await commitState(repo, "crawl: day 1", subjects, history);
      const c1b = await commitState(repo, "crawl: day 1 corrected", subjects, history);

      // Run 2: alpha drifts; beta is re-baselined (and its file changes); gamma cannot be reached.
      runs.push(runRecord(2, ["alpha"]));
      subjects["alpha"] = server("alpha", "v1");
      subjects["beta"] = server("beta", "v1", true);
      history = {
        ...history,
        runs: [...runs],
        servers: {
          ...history.servers,
          alpha: observed(0, 2, 2, 1, { lastChangedAt: at(2) }),
          beta: observed(0, 2, 0, 0, { windowStart: at(2) }),
          delta: observed(1, 2, 1, 0),
        },
        failures: { gamma: { consecutive: 1, kind: "unreachable", firstFailedAt: at(2), lastFailedAt: at(2) } },
      };
      const c2 = await commitState(repo, "crawl: day 2", subjects, history);

      // Run 3 drifts alpha and delta, and its commit never landed; run 4 drifts alpha again, and epsilon is pruned.
      runs.push(runRecord(3, ["alpha", "delta"]));
      runs.push(runRecord(4, ["alpha"]));
      subjects["alpha"] = server("alpha", "v3");
      subjects["delta"] = server("delta", "v3");
      delete subjects["epsilon"];
      history = {
        ...history,
        runs: [...runs],
        servers: {
          ...history.servers,
          alpha: observed(0, 4, 4, 3, { lastChangedAt: at(4) }),
          beta: observed(0, 4, 2, 0, { windowStart: at(2) }),
          delta: observed(1, 4, 3, 1, { lastChangedAt: at(3) }),
        },
        failures: { gamma: { consecutive: 3, kind: "unreachable", firstFailedAt: at(2), lastFailedAt: at(4) } },
      };
      const c4 = await commitState(repo, "crawl: day 4", subjects, history);

      const result = await backfillRecords({ repo, ref: "HEAD", now: new Date(at(5)) });
      const records = recordsSchema.parse(JSON.parse(serializeRecords(result.records)));

      expect(records.runs).toEqual([
        { at: at(0), commit: c0 },
        { at: at(1), commit: c1b },
        { at: at(2), commit: c2 },
        { at: at(3), commit: null },
        { at: at(4), commit: c4 },
      ]);
      expect(result.superseded).toEqual([c1]);
      expect(result.spans).toEqual([{ from: c2, to: c4, runs: [at(3), at(4)] }]);

      // alpha: one event for run 2, and one for the diff across runs 3 and 4, put on run 4: two where history counts three.
      const alpha = records.servers["alpha"]!;
      expect(alpha.events.map((event) => event.at)).toEqual([at(2), at(4)]);
      expect(alpha.events[0]).toEqual({ at: at(2), high: 1, medium: 0, low: 0, kinds: { "tool.description.changed": 1 }, members: ["read_file"] });
      expect(alpha.driftEvents).toBe(3);
      // delta drifted once, in the run with no commit: the diff across it is put on run 3, the one run that counted it.
      expect(records.servers["delta"]?.events.map((event) => event.at)).toEqual([at(3)]);
      // beta's change was the collector's: its re-baseline is not an event.
      expect(records.servers["beta"]?.events).toEqual([]);
      expect(result.skipped.rebaselined).toBe(1);
      expect(records.servers["gamma"]).toMatchObject({ events: [], failing: { kind: "unreachable", since: at(2), consecutive: 3 } });
      // Pruned, and still on record, with the address its last corpus file held.
      expect(records.servers["epsilon"]).toMatchObject({ events: [], remotes: ["https://epsilon.example.com/mcp"], namespace: "epsilon" });
      expect(records.servers["alpha"]?.remotes).toEqual(["https://alpha.example.com/mcp"]);

      expect(result.crossCheck.matching).toBe(4);
      expect(result.crossCheck.mismatched).toBe(1);
      expect(result.crossCheck.runOnly).toEqual([{ server: "alpha", at: at(3), reason: "spanned" }]);
      expect(result.crossCheck.diffOnly).toEqual([]);

      // And the crawl takes it from there.
      const state = await tempDir("stanchit-backfill-state-");
      await writeRecords(join(state, RECORDS_FILE), result.records);
      const read = await readRecords(state);
      expect(read?.servers["alpha"]?.events).toHaveLength(2);
    },
    60_000,
  );

  it("refuses a history a shallow fetch cut short, rather than reading the runs before the cut as missing", async () => {
    const repo = await tempDir("stanchit-backfill-");
    run(repo, "init", "-q", "-b", "crawl-state");
    for (const day of [0, 1]) await commitState(repo, `crawl: day ${day}`, { alpha: server("alpha", `v${day}`) }, { ...emptyHistory(), runs: [runRecord(0, []), ...(day === 1 ? [runRecord(1, ["alpha"])] : [])] });
    const clone = await tempDir("stanchit-backfill-clone-");
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", "crawl-state", `file://${repo}`, clone]);
    await expect(backfillRecords({ repo: clone, ref: "HEAD" })).rejects.toThrow(/shallow/);
    // The same branch, whole, reads.
    await expect(backfillRecords({ repo, ref: "HEAD" })).resolves.toMatchObject({ runs: 2, runsWithCommit: 2 });
  });

  it("refuses a branch with no history it can read", async () => {
    const repo = await tempDir("stanchit-backfill-");
    run(repo, "init", "-q", "-b", "crawl-state");
    await writeFile(join(repo, "README"), "x");
    run(repo, "add", "-A");
    run(repo, "commit", "-q", "-m", "not state");
    await expect(backfillRecords({ repo, ref: "HEAD" })).rejects.toThrow(/history\.json/);
  });

  it("reports git ending before it reads its input as git's failure, not an unhandled EPIPE", async () => {
    // Not a repository, so git exits at once; far more input than a pipe holds makes the write fail.
    const notRepo = await tempDir("stanchit-backfill-");
    const input = "HEAD:history.json\n".repeat(50_000);
    await expect(git(notRepo, ["cat-file", "--batch"], input)).rejects.toBeInstanceOf(BackfillError);
  });
});
