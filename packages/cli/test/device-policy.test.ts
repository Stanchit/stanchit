/**
 * `device push` and the runtime hook: the list it fetches after each reading and keeps for the hook,
 * and the hook's record it sends, against a control plane that serves the list and one from before
 * the hook that does not. Each test has a home of its own.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runDevice } from "../src/commands/device";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { appendHookLine, hookLogPath, type HookLine } from "../src/hook/log";
import { policyPath } from "../src/hook/policy";
import { collectHookCounts, hookSentPath, settleHookCounts, type CollectedHook } from "../src/hook/record";

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

let server: Server;
let origin = "";
const readings: Received[] = [];
const listRequests: Received[] = [];
let readingAnswer: { status: number; body: unknown } = { status: 201, body: {} };
let listAnswer: { status: number; body: unknown } = { status: 404, body: { error: "not_found" } };

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const received = { method: request.method, url: request.url, headers: request.headers, body };
      const answer = request.url === "/api/v1/devices/policy" ? (listRequests.push(received), listAnswer) : (readings.push(received), readingAnswer);
      response.writeHead(answer.status, { "content-type": "application/json" }).end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let root = "";
let home = "";
const saved = new Map<string, string | undefined>();

const LOCATIONS = ["XDG_CONFIG_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "STANCHIT_TOKEN", "STANCHIT_API_URL", "STANCHIT_USAGE", "APPDATA", "COPILOT_HOME", "GEMINI_CLI_HOME", "KIRO_HOME"];

function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const LIST = {
  version: 1,
  generatedAt: "2026-12-31T10:00:00.000Z",
  staleAfterHours: 168,
  hook: { mode: "denied-and-unpinned", onUnknown: "allow" },
  servers: [{ key: "stdio:npx:@modelcontextprotocol/server-memory", label: "@modelcontextprotocol/server-memory", decision: "approved", retired: false, tools: ["read_graph"] }],
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stanchit-device-policy-"));
  home = join(root, "home");
  await mkdir(home, { recursive: true });
  setEnv({ ...Object.fromEntries(LOCATIONS.map((name) => [name, undefined])), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") });
  await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } } }));
  readingAnswer = { status: 201, body: { deviceId: "dev_01", servers: 1, url: `${origin}/devices/dev_01` } };
  listAnswer = { status: 404, body: { error: "not_found" } };
});

afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  readings.length = 0;
  listRequests.length = 0;
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
  // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  try {
    const code = await run();
    return { code, stdout: plain(out.join("")), stderr: plain(err.join("")) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

const push = () => capture(() => runDevice({ action: "push", apiUrl: origin, token: "stch_device_test", usage: false, timeoutMs: 10_000 }));
const status = () => capture(() => runDevice({ action: "status", timeoutMs: 10_000 }));
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const line = (fields: Partial<HookLine> = {}): HookLine => ({ day: today(), client: "claude-code", folder: "~/code/web", server: "memory", tool: "delete_entities", decision: "denied", reason: "unpinned-tool", ...fields });
const bodyOf = (request: Received | undefined) => JSON.parse(request?.body ?? "") as Record<string, unknown>;

describe("against a control plane from before the hook", () => {
  it("sends the reading it always sent, says nothing of the list, and keeps none", async () => {
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    expect(readings).toHaveLength(1);
    expect(Object.keys(bodyOf(readings[0]))).toEqual(["device", "collectorVersion", "servers", "problems"]);
    expect(listRequests).toHaveLength(1);
    expect(listRequests[0]?.method).toBe("GET");
    expect(listRequests[0]?.headers["authorization"]).toBe("Bearer stch_device_test");
    expect(run.stdout).not.toContain("runtime hook");
    await expect(stat(policyPath())).rejects.toThrow();
  });

  it("never sends the hook's record to it, and says the list was not refreshed where the hook is in use", async () => {
    appendHookLine(line());
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    expect(bodyOf(readings[0])).not.toHaveProperty("hook");
    expect(run.stdout).toContain("the runtime hook's list was not refreshed: this control plane serves no list to developer machines (404)");
    expect(run.stdout).toContain("There is none on this machine, so the hook allows every MCP tool call.");
    // The record waits where the hook wrote it.
    expect((await readFile(hookLogPath(), "utf8")).trim()).toBe(JSON.stringify(line()));
  });
});

describe("against a control plane that serves the list", () => {
  beforeEach(() => {
    listAnswer = { status: 200, body: LIST };
  });

  it("keeps the list after the reading, owner-only, with when and where it was fetched", async () => {
    const before = Date.now();
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    const kept = JSON.parse(await readFile(policyPath(), "utf8")) as Record<string, unknown>;
    expect(kept).toEqual({ ...LIST, fetchedAt: expect.any(String), api: origin });
    expect(Date.parse(kept["fetchedAt"] as string)).toBeGreaterThanOrEqual(before - 1_000);
    expect(policyPath()).toBe(join(home, ".config", "stanchit", "policy.json"));
    if (process.platform !== "win32") expect((await stat(policyPath())).mode & 0o777).toBe(0o600);
    // Nothing left beside it from writing it whole and renaming it over.
    expect((await readdir(dirname(policyPath()))).filter((name) => name.includes("policy.json."))).toEqual([]);
    expect(run.stdout).toContain("runtime hook list: 1 server(s), denied-and-unpinned, a call it cannot decide: allow; kept in ~/.config/stanchit/policy.json");
    // The first reading to it carries no record: the list is fetched after it.
    expect(bodyOf(readings[0])).not.toHaveProperty("hook");
  });

  it("keeps the old list and fails nothing when a fetch fails, or the list is not one it reads", async () => {
    expect((await push()).code).toBe(EXIT_CLEAN);
    const first = await readFile(policyPath(), "utf8");
    for (const answer of [
      { status: 500, body: { error: { code: "internal", message: "down" } } },
      { status: 200, body: "not json" },
      { status: 200, body: { ...LIST, version: 2 } },
      { status: 200, body: { ...LIST, hook: { mode: "lockdown", onUnknown: "allow" } } },
    ]) {
      listAnswer = answer;
      const run = await push();
      expect(run.code).toBe(EXIT_CLEAN);
      expect(run.stdout).toContain("the runtime hook's list was not refreshed:");
      expect(run.stdout).toMatch(/The one fetched \d{4}-\d{2}-\d{2}T.* stays in place\./);
      expect(await readFile(policyPath(), "utf8")).toBe(first);
    }
  });

  it("says a plan without developer machines is why, and still exits 0 for the reading it took", async () => {
    listAnswer = { status: 402, body: { error: { code: "plan_limit", message: "Developer machines are on the Business plan." } } };
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    expect(run.stdout).toContain("the runtime hook's list was not refreshed:");
  });

  it("asks for no list when the reading is refused", async () => {
    readingAnswer = { status: 403, body: { error: { code: "forbidden", message: "wrong token" } } };
    expect((await push()).code).toBe(EXIT_INCOMPLETE);
    expect(listRequests).toHaveLength(0);
  });

  it("sends the hook's record once the control plane has served a list, and moves its lines out of hook.jsonl", async () => {
    await push();
    appendHookLine(line());
    appendHookLine(line());
    appendHookLine(line({ tool: "read_graph", decision: "allowed-unknown", reason: "no-list" }));
    appendHookLine(line({ day: daysAgo(2), server: "ghost", tool: "haunt", decision: "denied-unknown", reason: "unknown-server" }));
    // A line that went out of the window, and one the control plane would refuse, are never sent.
    await writeFile(hookLogPath(), `${JSON.stringify(line({ day: daysAgo(30) }))}\n{ broken\n`, { flag: "a" });

    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    const hook = bodyOf(readings[1])["hook"];
    expect(hook).toEqual({
      window: { from: daysAgo(6), to: today() },
      rows: [
        { ...line({ day: daysAgo(2), server: "ghost", tool: "haunt", decision: "denied-unknown", reason: "unknown-server" }), count: 1 },
        { ...line(), count: 2 },
        { ...line({ tool: "read_graph", decision: "allowed-unknown", reason: "no-list" }), count: 1 },
      ],
    });
    expect(run.stdout).toContain(`and 4 decision(s) of the runtime hook, ${daysAgo(6)} to ${today()}`);
    expect(run.stderr).toContain("1 line(s) of the hook's record could not be read and were left out");
    // The lines left hook.jsonl, and what was sent is kept to be sent again for its days.
    await expect(stat(hookLogPath())).rejects.toThrow();
    expect((await readdir(dirname(hookLogPath()))).filter((name) => name.endsWith(".sending.jsonl"))).toEqual([]);
    expect(JSON.parse(await readFile(hookSentPath(), "utf8"))).toEqual({ window: { from: daysAgo(6), to: today() }, rows: (hook as { rows: unknown[] }).rows, absorbed: [expect.stringMatching(/^hook-[0-9a-f]{12}\.sending\.jsonl$/)] });
  });

  it("sends every count for each day of its window, the ones already reported included, since a report replaces those days", async () => {
    await push();
    appendHookLine(line());
    appendHookLine(line());
    await push();
    expect((bodyOf(readings[1])["hook"] as { rows: Array<{ count: number }> }).rows).toEqual([{ ...line(), count: 2 }]);
    // An hour later, one more call: the day is sent with three, not one.
    appendHookLine(line());
    await push();
    expect((bodyOf(readings[2])["hook"] as { rows: Array<{ count: number }> }).rows).toEqual([{ ...line(), count: 3 }]);
    // And with nothing new, the same three again.
    await push();
    expect((bodyOf(readings[3])["hook"] as { rows: Array<{ count: number }> }).rows).toEqual([{ ...line(), count: 3 }]);
  });

  it("keeps the record when the reading is refused, and sends it with the next", async () => {
    await push();
    appendHookLine(line());
    readingAnswer = { status: 500, body: { error: { code: "internal", message: "down" } } };
    expect((await push()).code).toBe(EXIT_INCOMPLETE);
    appendHookLine(line());
    readingAnswer = { status: 201, body: { deviceId: "dev_01", servers: 1, url: `${origin}/devices/dev_01` } };
    expect((await push()).code).toBe(EXIT_CLEAN);
    expect((bodyOf(readings[2])["hook"] as { rows: Array<{ count: number }> }).rows).toEqual([{ ...line(), count: 2 }]);
  });

  it("drops a day from what it keeps once the day leaves the window", async () => {
    await push();
    appendHookLine(line({ day: daysAgo(6) }));
    appendHookLine(line());
    await push();
    expect((bodyOf(readings[1])["hook"] as { rows: unknown[] }).rows).toHaveLength(2);
    // A week on, the old day is past the window; only today's count is kept and sent.
    vi.useFakeTimers({ now: Date.now() + 86_400_000, toFake: ["Date"] });
    await push();
    const rows = (bodyOf(readings[2])["hook"] as { rows: Array<{ day: string }> }).rows;
    expect(rows.map((row) => row.day)).toEqual([daysAgo(1)]);
  });

  it("does not send the record to a control plane other than the one that served the list", async () => {
    await push();
    const kept = JSON.parse(await readFile(policyPath(), "utf8")) as Record<string, unknown>;
    await writeFile(policyPath(), JSON.stringify({ ...kept, api: "https://other.example.com" }));
    appendHookLine(line());
    await push();
    expect(bodyOf(readings[1])).not.toHaveProperty("hook");
  });

  it("tells the person, once, before the first send that carries the hook's record", async () => {
    await push();
    appendHookLine(line());
    const first = await push();
    expect(first.stderr).toContain("also sends what the runtime hook recorded on this machine");
    expect(first.stderr).toContain("the runtime hook's record of the MCP tool calls it did not simply allow (~/.config/stanchit/hook.jsonl)");
    expect(first.stderr).toContain("never an argument or the\n         time of a call");
    const device = JSON.parse(await readFile(join(home, ".config", "stanchit", "device.json"), "utf8")) as Record<string, unknown>;
    expect(device["noticeHook"]).toBe(true);
    appendHookLine(line());
    expect((await push()).stderr).not.toContain("Each time it runs");
  });
});

describe("device status", () => {
  it("shows the list's age, mode and what it does with a call it cannot decide, and the decisions not sent yet", async () => {
    listAnswer = { status: 200, body: { ...LIST, generatedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), hook: { mode: "approved-only", onUnknown: "deny" } } };
    await push();
    appendHookLine(line());
    appendHookLine(line({ decision: "denied-unknown", reason: "stale-list" }));
    const shown = await status();
    expect(shown.code).toBe(EXIT_CLEAN);
    expect(shown.stdout).toContain("Runtime hook");
    expect(shown.stdout).toMatch(/list {6}1 server\(s\), made \S+ \(3 hour\(s\) old\), from http:\/\/127\.0\.0\.1:\d+/);
    expect(shown.stdout).toContain("mode      approved-only; a call it cannot decide: deny");
    expect(shown.stdout).toContain("not sent  2 decision(s) on 1 day(s): 1 denied, 1 denied-unknown (1 unpinned-tool, 1 stale-list)");
    expect(shown.stdout).not.toMatch(/^ +stale +older/m);
  });

  it("says a list is stale, and what the hook then does", async () => {
    listAnswer = { status: 200, body: { ...LIST, generatedAt: "2026-01-01T00:00:00.000Z" } };
    await push();
    const shown = await status();
    expect(shown.stdout).toMatch(/stale +older than 168 hours, so the hook treats every call as one it cannot decide \(allowed\)/);
    expect(shown.stdout).toContain("not sent  no decision");
  });

  it("shows the hook's record before anything was sent, and the decisions sent with the last reading", async () => {
    appendHookLine(line());
    const before = await status();
    expect(before.stdout).toContain("Nothing has been sent from this machine by stanchit device push.");
    expect(before.stdout).toContain("list      none on this machine yet");
    expect(before.stdout).toContain("not sent  1 decision(s) on 1 day(s): 1 denied (1 unpinned-tool)");

    listAnswer = { status: 200, body: LIST };
    await push();
    await push();
    const after = await status();
    expect(after.stdout).toContain(`1 decision(s) of the runtime hook sent, ${daysAgo(6)} to ${today()} (UTC): 1 denied`);
    expect(after.stdout).toContain("not sent  no decision");
  });

  it("says nothing of the hook on a machine that never used it", async () => {
    await push();
    expect((await status()).stdout).not.toContain("Runtime hook");
  });
});

describe("the hook's counts, as they are collected and settled", () => {
  it("collects nothing on a machine where the hook never wrote", async () => {
    expect(await collectHookCounts()).toBeUndefined();
  });

  it("does not count again lines whose file a failed removal left behind", async () => {
    appendHookLine(line());
    const collected = (await collectHookCounts()) as CollectedHook;
    expect(collected.report.rows).toEqual([{ ...line(), count: 1 }]);
    // Settled, as after a report, but the renamed file is put back as if its removal had failed.
    const leftover = await readFile(join(dirname(hookLogPath()), collected.files[0]!), "utf8");
    expect(await settleHookCounts(collected)).toBeUndefined();
    await writeFile(join(dirname(hookLogPath()), collected.files[0]!), leftover);
    const again = (await collectHookCounts()) as CollectedHook;
    expect(again.report.rows).toEqual([{ ...line(), count: 1 }]);
    expect(again.files).toEqual([]);
  });

  it("sends no record for a day of more rows than a reading carries, and says why", async () => {
    const lines = Array.from({ length: 5_001 }, (_, index) => JSON.stringify(line({ tool: `tool_${index}` }))).join("\n");
    await mkdir(dirname(hookLogPath()), { recursive: true });
    await writeFile(hookLogPath(), `${lines}\n`);
    expect(await collectHookCounts()).toEqual({ omitted: expect.stringMatching(/alone make more than 5,000 rows/) });
  });
});
