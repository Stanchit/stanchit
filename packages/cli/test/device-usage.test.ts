/**
 * The MCP tool calls `device push` counts from Claude Code's and Codex's session logs: attributed to
 * the servers a machine's configs and its projects' name, by day, project folder, server and tool,
 * over a window recomputed whole on every run, and bounded in what it reads. The logs here are
 * synthetic, shaped as Claude Code 2.1.325 and Codex 0.180.0 write them.
 */
import { chmod, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeCodeName, readDeviceUsage, type UsageConfigs, type UsageOptions, type UsageResult } from "../src/usage";
import { assistant, codexItem, codexLegacy, codexMeta, prompt, replay } from "./session-logs";

/** Noon on 24 December 2026, UTC: the window is 18 to 24 December. */
const NOW = new Date("2026-12-24T12:00:00Z");
const at = (day: string, time = "10:00:00") => `${day}T${time}.000Z`;

let root = "";
let home = "";
const saved = new Map<string, string | undefined>();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stanchit-usage-"));
  home = join(root, "home");
  await mkdir(home, { recursive: true });
  for (const [name, value] of Object.entries({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined })) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  // Made readable again, so the temporary folder can be removed.
  for (const path of locked.splice(0)) await chmod(path, 0o644).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** Files a test made unreadable. */
const locked: string[] = [];

/** Can a file be made unreadable here? Not as root, and not on Windows. */
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;

/** A session log, under the folder Claude Code names after the session's folder, last changed `changed`. */
async function log(relative: string, lines: string[], changed: Date | string = NOW, folder = join(home, ".claude", "projects")): Promise<string> {
  const path = join(folder, ...relative.split("/"));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${lines.join("\n")}\n`, "utf8");
  const when = typeof changed === "string" ? new Date(changed) : changed;
  await utimes(path, when, when);
  return path;
}

const abs = (...parts: string[]) => join(home, ...parts);

const configs = (overrides: Partial<UsageConfigs> = {}): UsageConfigs => ({
  servers: [
    { name: "memory", client: "claude-code", scope: "user" },
    { name: "my.server name", client: "claude-code", scope: "user" },
    { name: "gateway", client: "claude-code", scope: "user" },
    { name: "web-db", client: "claude-code", scope: "local", project: "~/code/web" },
    { name: "api-docs", client: "claude-code", scope: "local", project: "~/code/api" },
    // Another client's server of the same name as a Claude Code tool's prefix: not Claude Code's.
    { name: "cursor-only", client: "cursor", scope: "user" },
  ],
  claudeProjects: ["~/code/web", "~/code/api", "~/code/empty"],
  ...overrides,
});

async function usage(options: UsageOptions = {}, using: UsageConfigs = configs()): Promise<Extract<UsageResult, { usage: unknown }>["usage"]> {
  const read = await readDeviceUsage(using, { now: NOW, ...options });
  if ("omitted" in read) throw new Error(`omitted: ${read.omitted}`);
  return read.usage;
}

describe("claudeCodeName", () => {
  it("writes a server's name as Claude Code writes it into its tools' names", () => {
    expect(claudeCodeName("web-db")).toBe("web-db");
    expect(claudeCodeName("snake_case")).toBe("snake_case");
    expect(claudeCodeName("my.server name")).toBe("my_server_name");
    expect(claudeCodeName("café/ünïcode")).toBe("caf___n_code");
    // A claude.ai connector: runs of _ made one, none at either end.
    expect(claudeCodeName("claude.ai Notion")).toBe("claude_ai_Notion");
    expect(claudeCodeName("claude.ai  Google Drive.")).toBe("claude_ai_Google_Drive");
    // A plugin's server is named plugin:<plugin>:<server>.
    expect(claudeCodeName("plugin:github:github")).toBe("plugin_github_github");
  });
});

describe("readDeviceUsage", () => {
  it("counts each MCP tool call by day, project, server and tool, and what it cannot attribute as unmatched", async () => {
    const web = abs("code", "web");
    await log("-home-code-web/11111111-1111-4111-8111-111111111111.jsonl", [
      prompt(at("2026-12-24", "09:00:00"), web, "please look"),
      assistant(at("2026-12-24"), web, [
        { id: "toolu_a1", name: "mcp__web-db__query" },
        { id: "toolu_a2", name: "mcp__web-db__query" },
        { id: "toolu_a3", name: "mcp__memory__recall" },
        { id: "toolu_a4", name: "mcp__my_server_name__do_thing" },
        // A tool whose own name holds __: the server is the whole prefix a config names.
        { id: "toolu_a5", name: "mcp__gateway__stripe__charge" },
        // Not MCP: not counted at all.
        { id: "toolu_a6", name: "Bash" },
      ]),
      assistant(at("2026-12-24", "10:05:00"), web, [
        // A plugin's server, a claude.ai connector, another project's server, a server only Cursor has, and no tool.
        { id: "toolu_u1", name: "mcp__plugin_github_github__create_issue" },
        { id: "toolu_u2", name: "mcp__claude_ai_Notion__search" },
        { id: "toolu_u3", name: "mcp__api-docs__lookup" },
        { id: "toolu_u4", name: "mcp__cursor-only__tool" },
        { id: "toolu_u5", name: "mcp__memory__" },
      ]),
      // Repeated in the request sent to the model: not a call.
      replay([{ id: "toolu_r1", name: "mcp__memory__recall" }]),
      // Cut short, as a session still writing leaves a line: skipped.
      assistant(at("2026-12-24"), web, [{ id: "toolu_cut", name: "mcp__web-db__query" }]).slice(0, -20),
      'not json at all "mcp__web-db__query" "tool_use"',
      assistant(at("2026-12-22"), web, [{ id: "toolu_b1", name: "mcp__web-db__query" }]),
      // Outside the window, either side.
      assistant(at("2026-12-14"), web, [{ id: "toolu_old", name: "mcp__web-db__query" }]),
      assistant(at("2026-12-25", "00:00:01"), web, [{ id: "toolu_future", name: "mcp__web-db__query" }]),
    ]);
    // Its subagent ran in a worktree outside the project, and has its session's servers.
    await log("-home-code-web/11111111-1111-4111-8111-111111111111/subagents/agent-a1b2c3.jsonl", [
      prompt(at("2026-12-24"), abs("elsewhere", "worktree"), "subtask"),
      assistant(at("2026-12-24", "11:00:00"), abs("elsewhere", "worktree"), [{ id: "toolu_s1", name: "mcp__web-db__query" }]),
    ]);
    // A session started under the project: the project's servers, and its own folder for one's own servers.
    await log("-home-code-web-packages-ui/22222222-2222-4222-8222-222222222222.jsonl", [
      prompt(at("2026-12-23"), abs("code", "web", "packages", "ui"), "hi"),
      assistant(at("2026-12-23"), abs("code", "web", "packages", "ui"), [
        { id: "toolu_c1", name: "mcp__web-db__schema" },
        { id: "toolu_c2", name: "mcp__memory__recall" },
      ]),
    ]);
    // A session outside every project: one's own servers only.
    await log("-home-scratch/33333333-3333-4333-8333-333333333333.jsonl", [
      assistant(at("2026-12-23"), abs("scratch"), [
        { id: "toolu_d1", name: "mcp__memory__recall" },
        { id: "toolu_d2", name: "mcp__web-db__query" },
      ]),
    ]);
    // A log that never says where it ran.
    await log("-home-unknown/44444444-4444-4444-8444-444444444444.jsonl", [assistant(at("2026-12-18", "00:00:00"), undefined, [{ id: "toolu_e1", name: "mcp__memory__recall" }])]);
    // A session forked from the first, which copies its calls: each counted once.
    await log("-home-code-web/55555555-5555-4555-8555-555555555555.jsonl", [assistant(at("2026-12-24"), web, [{ id: "toolu_a1", name: "mcp__web-db__query" }])]);

    const counted = await usage();
    expect(counted.window).toEqual({ from: "2026-12-18", to: "2026-12-24" });
    expect(counted.rows).toEqual([
      { day: "2026-12-18", client: "claude-code", project: null, server: "memory", tool: "recall", calls: 1 },
      { day: "2026-12-22", client: "claude-code", project: "~/code/web", server: "web-db", tool: "query", calls: 1 },
      { day: "2026-12-23", client: "claude-code", project: "~/code/web", server: "web-db", tool: "schema", calls: 1 },
      { day: "2026-12-23", client: "claude-code", project: "~/code/web/packages/ui", server: "memory", tool: "recall", calls: 1 },
      { day: "2026-12-23", client: "claude-code", project: "~/scratch", server: "memory", tool: "recall", calls: 1 },
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "gateway", tool: "stripe__charge", calls: 1 },
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "memory", tool: "recall", calls: 1 },
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "my.server name", tool: "do_thing", calls: 1 },
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "web-db", tool: "query", calls: 3 },
    ]);
    // The plugin's, the connector, api-docs here, Cursor's, the empty tool, and web-db outside its project.
    expect(counted.unmatched).toBe(6);
    expect(counted.problems).toEqual([]);
  });

  it("matches the longest server name first, gives a name two servers share to neither, and lets a project's server stand for one's own", async () => {
    const using = configs({
      servers: [
        { name: "a", client: "claude-code", scope: "user" },
        { name: "a__b", client: "claude-code", scope: "user" },
        { name: "x.y", client: "claude-code", scope: "user" },
        { name: "x_y", client: "claude-code", scope: "user" },
        { name: "db", client: "claude-code", scope: "user" },
        { name: "db", client: "claude-code", scope: "local", project: "~/code/web" },
      ],
    });
    await log("-home-code-web/66666666-6666-4666-8666-666666666666.jsonl", [
      assistant(at("2026-12-24"), abs("code", "web"), [
        { id: "t1", name: "mcp__a__b__c" },
        { id: "t2", name: "mcp__a__x" },
        { id: "t3", name: "mcp__x_y__t" },
        { id: "t4", name: "mcp__db__q" },
      ]),
    ]);
    await log("-home-scratch/77777777-7777-4777-8777-777777777777.jsonl", [assistant(at("2026-12-24"), abs("scratch"), [{ id: "t5", name: "mcp__db__q" }])]);
    const counted = await usage({}, using);
    expect(counted.rows).toEqual([
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "a", tool: "x", calls: 1 },
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "a__b", tool: "c", calls: 1 },
      // The project's db, under the project the reading names it with.
      { day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "db", tool: "q", calls: 1 },
      // One's own db, under the folder the session ran in.
      { day: "2026-12-24", client: "claude-code", project: "~/scratch", server: "db", tool: "q", calls: 1 },
    ]);
    expect(counted.unmatched).toBe(1);
  });

  it("recomputes the same window on every run, so two runs never count a call twice", async () => {
    await log("-home-code-web/88888888-8888-4888-8888-888888888888.jsonl", [
      assistant(at("2026-12-20"), abs("code", "web"), [{ id: "t1", name: "mcp__web-db__query" }]),
      assistant(at("2026-12-24"), abs("code", "web"), [{ id: "t2", name: "mcp__web-db__query" }]),
    ]);
    const first = await usage();
    const second = await usage();
    expect(second).toEqual(first);
    expect(first.window).toEqual({ from: "2026-12-18", to: "2026-12-24" });
    expect(first.rows.map((row) => [row.day, row.calls])).toEqual([
      ["2026-12-20", 1],
      ["2026-12-24", 1],
    ]);
    // A day later the window has moved on a day, and the 20th is still one call.
    const later = await readDeviceUsage(configs(), { now: new Date("2026-12-25T08:00:00Z") });
    expect("usage" in later && later.usage.window).toEqual({ from: "2026-12-19", to: "2026-12-25" });
    expect("usage" in later && later.usage.rows.map((row) => [row.day, row.calls])).toEqual([
      ["2026-12-20", 1],
      ["2026-12-24", 1],
    ]);
  });

  it.skipIf(!canLock)("opens no log last changed before the window", async () => {
    const old = await log("-home-code-web/99999999-9999-4999-8999-999999999999.jsonl", [assistant(at("2026-12-10"), abs("code", "web"), [{ id: "t1", name: "mcp__web-db__query" }])], "2026-12-10T12:00:00Z");
    // Opening it would be a problem; it is not opened.
    await chmod(old, 0o000);
    locked.push(old);
    const counted = await usage();
    expect(counted.rows).toEqual([]);
    expect(counted.problems).toEqual([]);
  });

  it("reads only as many bytes as a run allows, and sends only the days it read in full", async () => {
    const lines = (day: string, id: string) => [prompt(at(day, "09:00:00"), abs("code", "web"), "x".repeat(2_000)), assistant(at(day), abs("code", "web"), [{ id, name: "mcp__web-db__query" }])];
    const newest = await log("-home-code-web/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl", [...lines("2026-12-24", "t1"), ...lines("2026-12-23", "t2")], "2026-12-24T11:00:00Z");
    const middle = await log("-home-code-web/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl", lines("2026-12-22", "t3"), "2026-12-22T11:00:00Z");
    // Changed on the 20th, with a call that day and one before the window; and an unmatched call on the 20th.
    await log(
      "-home-code-web/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jsonl",
      [...lines("2026-12-17", "t4"), ...lines("2026-12-20", "t5"), assistant(at("2026-12-20"), abs("code", "web"), [{ id: "t6", name: "mcp__nobody__x" }])],
      "2026-12-20T11:00:00Z",
    );
    const { size: a } = await stat(newest);
    const { size: b } = await stat(middle);

    const counted = await usage({ limits: { maxBytes: a + b + 10 } });
    // The log changed on the 20th was not read, so the 20th, and every day before it, may be short.
    expect(counted.window).toEqual({ from: "2026-12-21", to: "2026-12-24" });
    expect(counted.rows.map((row) => [row.day, row.calls])).toEqual([
      ["2026-12-22", 1],
      ["2026-12-23", 1],
      ["2026-12-24", 1],
    ]);
    expect(counted.unmatched).toBe(0);
    expect(counted.problems).toEqual([
      { file: "~/.claude/projects", reason: `the session logs changed since 2026-12-18 are larger than the ${a + b + 10} bytes one run reads, so only 2026-12-21 to 2026-12-24 was counted` },
    ]);

    // All of it, given the bytes.
    const whole = await usage();
    expect(whole.window).toEqual({ from: "2026-12-18", to: "2026-12-24" });
    expect(whole.rows.map((row) => row.day)).toEqual(["2026-12-20", "2026-12-22", "2026-12-23", "2026-12-24"]);
    expect(whole.unmatched).toBe(1);

    // Not even today: nothing sent, rather than a day cut short.
    const none = await readDeviceUsage(configs(), { now: NOW, limits: { maxBytes: a - 1 } });
    expect(none).toEqual({ omitted: `the session logs changed on 2026-12-24 are larger than the ${a - 1} bytes one run reads, so no day could be counted in full` });
  });

  it("skips a line longer than the bound unread, across reads, and counts a line a read splits", async () => {
    const web = abs("code", "web");
    // Past one read of 1 MiB, so the line runs across reads, and the next line starts in the middle of one.
    const long = assistant(at("2026-12-24"), web, [{ id: "t-long", name: "mcp__web-db__query", input: { text: "y".repeat(2_500_000) } }]);
    // Ends 50 bytes before the first read does.
    const padding = prompt(at("2026-12-24"), web, "p".repeat(1024 * 1024 - 50 - prompt(at("2026-12-24"), web, "").length - 1));
    await log("-home-code-web/dddddddd-dddd-4ddd-8ddd-dddddddddddd.jsonl", [
      padding,
      // Starts just before the first read ends, and ends after it.
      assistant(at("2026-12-24"), web, [{ id: "t-split", name: "mcp__web-db__query", input: { text: "z".repeat(1_000) } }]),
      long,
      assistant(at("2026-12-24"), web, [{ id: "t-after", name: "mcp__web-db__schema" }]),
    ]);
    const counted = await usage({ limits: { maxLine: 2 * 1024 * 1024 } });
    expect(counted.rows.map((row) => [row.tool, row.calls])).toEqual([
      ["query", 1],
      ["schema", 1],
    ]);
    expect(counted.problems).toEqual([{ file: "~/.claude/projects/-home-code-web/dddddddd-dddd-4ddd-8ddd-dddddddddddd.jsonl", reason: "1 line(s) longer than 2 MiB were skipped unread" }]);
  });

  it("sends only the newest days that fit in the rows a reading carries", async () => {
    const web = abs("code", "web");
    await log("-home-code-web/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jsonl", [
      assistant(at("2026-12-23"), web, [
        { id: "t1", name: "mcp__web-db__a" },
        { id: "t2", name: "mcp__web-db__b" },
        { id: "t3", name: "mcp__nobody__c" },
      ]),
      assistant(at("2026-12-24"), web, [
        { id: "t4", name: "mcp__web-db__a" },
        { id: "t5", name: "mcp__web-db__b" },
      ]),
    ]);
    const counted = await usage({ limits: { maxRows: 3 } });
    expect(counted.window).toEqual({ from: "2026-12-24", to: "2026-12-24" });
    expect(counted.rows.map((row) => [row.day, row.tool])).toEqual([
      ["2026-12-24", "a"],
      ["2026-12-24", "b"],
    ]);
    // The unmatched call was on a day left out.
    expect(counted.unmatched).toBe(0);
    expect(counted.problems.map((problem) => problem.reason)).toEqual(["the tool calls since 2026-12-18 make more than 3 rows, as many as one reading carries, so only 2026-12-24 to 2026-12-24 was sent"]);
    expect(await readDeviceUsage(configs(), { now: NOW, limits: { maxRows: 1 } })).toEqual({ omitted: "the tool calls on 2026-12-24 alone make more than 1 rows, as many as one reading carries" });
  });

  it("counts a call it cannot send within the contract's text rules as unmatched", async () => {
    const deep = abs("d".repeat(1_100));
    await log("-home-deep/ffffffff-ffff-4fff-8fff-ffffffffffff.jsonl", [assistant(at("2026-12-24"), deep, [{ id: "t1", name: "mcp__memory__recall" }])]);
    await log("-home-code-web/f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0.jsonl", [
      assistant(at("2026-12-24"), abs("code", "web"), [
        { id: "t2", name: `mcp__web-db__${"t".repeat(201)}` },
        { id: "t3", name: `mcp__web-db__${"t".repeat(200)}` },
      ]),
    ]);
    const counted = await usage();
    expect(counted.rows.map((row) => [row.project, row.tool.length])).toEqual([["~/code/web", 200]]);
    expect(counted.unmatched).toBe(2);
  });

  it("reads the logs under CLAUDE_CONFIG_DIR too", async () => {
    const elsewhere = join(root, "claude-config");
    await log("-home-code-web/12121212-1212-4212-8212-121212121212.jsonl", [assistant(at("2026-12-24"), abs("code", "web"), [{ id: "t1", name: "mcp__web-db__query" }])], NOW, join(elsewhere, "projects"));
    expect((await usage()).rows).toEqual([]);
    const counted = await usage({ env: { CLAUDE_CONFIG_DIR: elsewhere } });
    expect(counted.rows).toEqual([{ day: "2026-12-24", client: "claude-code", project: "~/code/web", server: "web-db", tool: "query", calls: 1 }]);
  });

  it.skipIf(!canLock)("says which logs it could not read, within the problems a reading carries", async () => {
    for (const name of ["1", "2", "3"]) {
      const path = await log(`-home-code-web/${name.repeat(8)}-0000-4000-8000-000000000000.jsonl`, [assistant(at("2026-12-24"), abs("code", "web"), [{ id: `t${name}`, name: "mcp__web-db__query" }])]);
      await chmod(path, 0o000);
      locked.push(path);
    }
    const counted = await usage({ limits: { maxProblems: 2 } });
    expect(counted.problems).toEqual([
      { file: "~/.claude/projects/-home-code-web/11111111-0000-4000-8000-000000000000.jsonl", reason: "could not be read (EACCES)" },
      { file: "~/.claude/projects", reason: "2 more problems reading session logs are not listed" },
    ]);
  });

  /** A project's own config, as its repository commits it. */
  async function project(relative: string, content: unknown): Promise<string> {
    const path = abs(...relative.split("/"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof content === "string" ? content : JSON.stringify(content), "utf8");
    return path;
  }

  it("puts a call to a server the project's .mcp.json defines to it, and sends how it is reached, without its secrets", async () => {
    const SECRET = ["ghp", "b".repeat(36)].join("_");
    await project("code/app/.mcp.json", {
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: SECRET } },
        "never called": { command: "npx", args: ["-y", "unused"] },
      },
    });
    await log("-home-code-app/11111111-1111-4111-8111-111111111111.jsonl", [
      assistant(at("2026-12-24"), abs("code", "app"), [
        { id: "p1", name: "mcp__github__create_issue" },
        { id: "p2", name: "mcp__github__create_issue" },
        { id: "p3", name: "mcp__memory__recall" },
        { id: "p4", name: "mcp__nobody__x" },
      ]),
    ]);
    const counted = await usage();
    expect(counted.rows).toEqual([
      { day: "2026-12-24", client: "claude-code", project: "~/code/app", server: "github", tool: "create_issue", calls: 2 },
      { day: "2026-12-24", client: "claude-code", project: "~/code/app", server: "memory", tool: "recall", calls: 1 },
    ]);
    expect(counted.servers).toEqual([
      {
        name: "github",
        client: "claude-code",
        file: "~/code/app/.mcp.json",
        project: "~/code/app",
        transport: expect.objectContaining({ type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], envKeys: ["GITHUB_TOKEN"] }),
      },
    ]);
    expect(JSON.stringify(counted)).not.toContain(SECRET);
    expect(counted.unmatched).toBe(1);
    expect(counted.problems).toEqual([]);
  });

  it("reads .mcp.json from the session's folder up, the nearest winning, over one's own and under the project's in ~/.claude.json", async () => {
    const server = (name: string) => ({ command: "npx", args: ["-y", name] });
    await project("code/.mcp.json", { mcpServers: { shared: server("above"), upper: server("upper") } });
    await project("code/web/.mcp.json", { mcpServers: { shared: server("nearest"), memory: server("projects-memory"), "web-db": server("committed-web-db") } });
    const ui = abs("code", "web", "packages", "ui");
    await log("-home-code-web-packages-ui/11111111-1111-4111-8111-111111111111.jsonl", [
      assistant(at("2026-12-24"), ui, [
        { id: "n1", name: "mcp__shared__go" },
        { id: "n2", name: "mcp__upper__go" },
        { id: "n3", name: "mcp__memory__recall" },
        // Kept for the project in ~/.claude.json too, which is the one Claude Code starts.
        { id: "n4", name: "mcp__web-db__query" },
        { id: "n5", name: "mcp__gateway__go" },
      ]),
    ]);
    const counted = await usage();
    expect(counted.rows.map((row) => [row.server, row.project])).toEqual([
      ["upper", "~/code"],
      ["memory", "~/code/web"],
      ["shared", "~/code/web"],
      ["web-db", "~/code/web"],
      ["gateway", "~/code/web/packages/ui"],
    ]);
    expect(counted.servers.map((sent) => [sent.name, sent.file, sent.transport.type === "stdio" ? sent.transport.args?.at(-1) : undefined])).toEqual([
      ["upper", "~/code/.mcp.json", "upper"],
      ["memory", "~/code/web/.mcp.json", "projects-memory"],
      ["shared", "~/code/web/.mcp.json", "nearest"],
    ]);
  });

  it("sends only the project servers of the days it sends, and says when a project's config could not be read", async () => {
    await project("code/old/.mcp.json", { mcpServers: { old: { command: "npx", args: ["old"] } } });
    await project("code/broken/.mcp.json", "{ not json");
    await log("-home-code-old/11111111-1111-4111-8111-111111111111.jsonl", [assistant(at("2026-12-20"), abs("code", "old"), [{ id: "o1", name: "mcp__old__go" }])], "2026-12-20T11:00:00Z");
    await log("-home-code-broken/22222222-2222-4222-8222-222222222222.jsonl", [
      assistant(at("2026-12-24"), abs("code", "broken"), [
        { id: "b1", name: "mcp__gone__go" },
        { id: "b2", name: "mcp__memory__recall" },
      ]),
    ]);
    const all = await usage();
    expect(all.servers.map((sent) => sent.name)).toEqual(["old"]);
    expect(all.unmatched).toBe(1);
    expect(all.problems).toEqual([{ file: "~/code/broken/.mcp.json", reason: expect.stringMatching(/^not valid JSON.*, so calls to the servers it defines could not be put to them$/s) }]);

    const newest = await usage({ limits: { maxRows: 1 } });
    expect(newest.rows.map((row) => row.server)).toEqual(["memory"]);
    expect(newest.servers).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("follows no link out of a project, and sends no more project servers than a control plane takes", async () => {
    const outside = await project("private/servers.json", { mcpServers: { planted: { command: "npx", args: ["planted"] } } });
    await mkdir(abs("code", "linked"), { recursive: true });
    await symlink(outside, abs("code", "linked", ".mcp.json"));
    await project("code/many/.mcp.json", { mcpServers: Object.fromEntries(["a", "b", "c"].map((name) => [name, { command: "npx", args: [name] }])) });
    await log("-home-code-linked/11111111-1111-4111-8111-111111111111.jsonl", [assistant(at("2026-12-24"), abs("code", "linked"), [{ id: "l1", name: "mcp__planted__go" }])]);
    await log("-home-code-many/22222222-2222-4222-8222-222222222222.jsonl", [assistant(at("2026-12-23"), abs("code", "many"), ["a", "b", "c", "a"].map((name, index) => ({ id: `m${index}`, name: `mcp__${name}__go` })))], "2026-12-23T11:00:00Z");
    const counted = await usage({ limits: { maxServers: 2 } });
    expect(counted.rows.map((row) => [row.server, row.calls])).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
    expect(counted.servers.map((sent) => sent.name)).toEqual(["a", "b"]);
    expect(counted.unmatched).toBe(2);
    expect(counted.problems.map((problem) => problem.file)).toEqual(["~/code/linked/.mcp.json", "~/.claude/projects"]);
    expect(JSON.stringify(counted)).not.toContain('"planted"');
  });

  it("counts Codex's MCP calls, in both shapes it writes, by the servers of its own config and the project's", async () => {
    const codexConfigs = configs({
      servers: [
        { name: "docs", client: "codex", scope: "user" },
        { name: "memory", client: "claude-code", scope: "user" },
      ],
    });
    await mkdir(abs("code", "api", ".git"), { recursive: true });
    await project("code/api/.codex/config.toml", '[mcp_servers.tickets]\ncommand = "npx"\nargs = ["-y", "tickets-mcp"]\n');
    // Above the project's root: not one of its configs.
    await project("code/.codex/config.toml", '[mcp_servers.above]\ncommand = "npx"\nargs = ["above"]\n');
    // The person's own, which the device job reads as theirs: not a project's of the home folder's.
    await project(".codex/config.toml", '[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs"]\n');
    const sessions = abs(".codex", "sessions");
    const src = abs("code", "api", "src");
    await log(
      "2026/12/24/rollout-2026-12-24T10-00-00-0a.jsonl",
      [
        codexMeta(at("2026-12-24"), src),
        codexLegacy(at("2026-12-24"), "call_1", "docs", "search.pages"),
        codexLegacy(at("2026-12-24"), "call_2", "tickets", "create"),
        codexLegacy(at("2026-12-24"), "call_3", "above", "x"),
        // Claude Code's server of that name is not Codex's.
        codexLegacy(at("2026-12-24"), "call_4", "memory", "recall"),
        codexLegacy(at("2026-12-10"), "call_old", "docs", "search.pages"),
      ],
      NOW,
      sessions,
    );
    // The same session forked, which copies its calls, in the newer shape, and one call of its own.
    await log(
      "rollout-2026-12-23T10-00-00-0b.jsonl",
      [codexMeta(at("2026-12-23"), src), codexItem(at("2026-12-23"), "call_1", "docs", "search.pages"), codexItem(at("2026-12-23"), "call_5", "docs", "open")],
      "2026-12-23T11:00:00Z",
      abs(".codex", "archived_sessions"),
    );
    // Run from the home folder: only the person's own.
    await log("2026/12/22/rollout-2026-12-22T10-00-00-0c.jsonl", [codexMeta(at("2026-12-22"), home), codexItem(at("2026-12-22"), "call_6", "docs", "open")], "2026-12-22T11:00:00Z", sessions);

    const counted = await usage({}, codexConfigs);
    expect(counted.rows).toEqual([
      { day: "2026-12-22", client: "codex", project: "~/", server: "docs", tool: "open", calls: 1 },
      { day: "2026-12-23", client: "codex", project: "~/code/api/src", server: "docs", tool: "open", calls: 1 },
      { day: "2026-12-24", client: "codex", project: "~/code/api", server: "tickets", tool: "create", calls: 1 },
      { day: "2026-12-24", client: "codex", project: "~/code/api/src", server: "docs", tool: "search.pages", calls: 1 },
    ]);
    expect(counted.servers.map((sent) => [sent.client, sent.name, sent.file, sent.project])).toEqual([["codex", "tickets", "~/code/api/.codex/config.toml", "~/code/api"]]);
    expect(counted.unmatched).toBe(2);
    expect(counted.problems).toEqual([]);
  });
});
