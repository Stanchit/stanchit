/**
 * `stanchit hook claude-code`, from Claude Code's input to what it prints and records: the server
 * found as Claude Code found it, keyed as the control plane keys what `device push` sent, and every
 * way it can fail to decide ending in what the organization chose, never in a hang or a crash.
 *
 * Each test has a home of its own; nothing here reads or writes the real `~/.config/stanchit`.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverIdentity } from "@stanchit/core";
import { claudeCodeHook, HOOK_DEADLINE_MS, type HookContext, type HookRun } from "../src/commands/hook";
import { describeServers } from "../src/config/described";
import { appendHookLine, hookLogPath, MAX_PENDING_BYTES, type HookLine } from "../src/hook/log";
import type { HookMode, RuntimePolicy } from "../src/hook/policy";

/** A resolution that throws, for the one test of an error inside the decision. */
const faults = vi.hoisted(() => ({ resolve: false }));
vi.mock("../src/hook/resolve", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/hook/resolve")>();
  return { ...actual, resolveClaudeCodeServer: (...args: Parameters<typeof actual.resolveClaudeCodeServer>) => (faults.resolve ? Promise.reject(new Error("boom")) : actual.resolveClaudeCodeServer(...args)) };
});

const CLI = fileURLToPath(new URL("..", import.meta.url));
const NOW = new Date("2026-12-31T12:00:00.000Z");
const DAY = "2026-12-31";

let root = "";
let home = "";
let web = "";
const saved = new Map<string, string | undefined>();

function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

async function write(path: string, content: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

/** The key the control plane gives a server as `device push` sends it from this file. */
function keyOf(map: unknown, name: string): string {
  const server = describeServers({ mcpServers: map }, { client: "claude-code", file: "~/.claude.json", scope: "user" }).servers.find((entry) => entry.name === name);
  return serverIdentity(server!.transport).key;
}

const USER = {
  memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory@2.2.2"], env: { TOKEN: "x" } },
  "my.tools": { command: "uvx", args: ["acme-tools==1.0"] },
  gateway: { type: "http", url: "https://gateway.example.com/mcp?key=secret" },
};
const LOCAL = { "web-db": { command: "npx", args: ["-y", "web-db"] }, memory: { type: "http", url: "https://memory.example.com/mcp" } };
const PROJECT = { docs: { type: "http", url: "https://docs.example.com/mcp/" }, memory: { command: "node", args: ["./memory.js"] } };

const KEYS = {
  memory: "stdio:npx:@modelcontextprotocol/server-memory",
  myTools: "stdio:uvx:acme-tools",
  gateway: "http:https://gateway.example.com/mcp",
  webDb: "stdio:npx:web-db",
  localMemory: "http:https://memory.example.com/mcp",
  docs: "http:https://docs.example.com/mcp",
  projectMemory: "stdio:node:./memory.js",
};

function list(mode: HookMode, servers: RuntimePolicy["servers"], fields: Partial<RuntimePolicy> & { onUnknown?: "allow" | "deny" } = {}): Record<string, unknown> {
  const { onUnknown = "allow", ...rest } = fields;
  return { version: 1, generatedAt: "2026-12-31T10:00:00.000Z", staleAfterHours: 168, hook: { mode, onUnknown }, servers, fetchedAt: "2026-12-31T10:05:00.000Z", api: "https://stanchit.example.com", ...rest };
}

const approved = (key: string, tools: string[], fields: Partial<RuntimePolicy["servers"][number]> = {}) => ({ key, label: key, decision: "approved", retired: false, tools, ...fields });

const policyFile = () => join(home, ".config", "stanchit", "policy.json");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stanchit-hook-"));
  home = join(root, "home");
  web = join(home, "code", "web");
  setEnv({ HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), CLAUDE_PROJECT_DIR: undefined, CODEX_HOME: undefined });
  await write(join(home, ".claude.json"), { mcpServers: USER, projects: { [web]: { mcpServers: LOCAL }, [join(home, "code", "other")]: { allowedTools: [] } } });
  await write(join(web, ".mcp.json"), { mcpServers: PROJECT });
  faults.resolve = false;
});

afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  await rm(root, { recursive: true, force: true });
});

function context(fields: Partial<HookContext> = {}): HookContext {
  return { now: NOW, env: process.env, cwd: root, deadlineMs: HOOK_DEADLINE_MS, ...fields };
}

/** Claude Code's `PreToolUse` input for an MCP tool, as its hooks documentation gives it. */
function event(toolName: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "abc123",
    transcript_path: join(home, ".claude", "projects", "x", "abc123.jsonl"),
    cwd: web,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: { query: "SELECT secret FROM users" },
    tool_use_id: "toolu_01ABC",
    ...fields,
  });
}

const run = (input: string | string[], fields: Partial<HookContext> = {}): Promise<HookRun> => claudeCodeHook((Array.isArray(input) ? input : [input]).map((chunk) => Buffer.from(chunk)), context(fields));

/** The deny Claude Code reads: one object, `hookSpecificOutput` and nothing else in it. */
function denied(result: HookRun): string {
  expect(result.output).toBeDefined();
  const parsed = JSON.parse(result.output!) as Record<string, unknown>;
  expect(Object.keys(parsed)).toEqual(["hookSpecificOutput"]);
  const output = parsed["hookSpecificOutput"] as Record<string, unknown>;
  expect(Object.keys(output).sort()).toEqual(["hookEventName", "permissionDecision", "permissionDecisionReason"]);
  expect(output["hookEventName"]).toBe("PreToolUse");
  expect(output["permissionDecision"]).toBe("deny");
  expect(typeof output["permissionDecisionReason"]).toBe("string");
  return output["permissionDecisionReason"] as string;
}

const line = (fields: Partial<HookLine>): HookLine => ({ day: DAY, client: "claude-code", folder: "~/code/web", server: "memory", tool: "read_graph", decision: "denied", reason: "unpinned-tool", ...fields });

describe("the identity it looks up", () => {
  it("is the one the control plane gives what device push sends", () => {
    expect(keyOf(USER, "memory")).toBe(KEYS.memory);
    expect(keyOf(USER, "my.tools")).toBe(KEYS.myTools);
    expect(keyOf(USER, "gateway")).toBe(KEYS.gateway);
  });
});

describe("a call it can decide", () => {
  it("leaves a pinned tool of an approved server to Claude Code, printing and recording nothing", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.memory, ["read_graph"])]));
    // Outside the project, so the person's own server is the one called.
    expect(await run(event("mcp__memory__read_graph", { cwd: join(home, "elsewhere") }))).toEqual({ output: undefined, line: undefined });
  });

  it("denies a tool no lock pins, and says so to Claude", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.memory, ["read_graph"])]));
    const result = await run(event("mcp__memory__delete_entities", { cwd: join(home, "elsewhere") }));
    expect(denied(result)).toBe('Stanchit blocked the tool "delete_entities" of the MCP server "memory": no lock your organization approved pins this tool, so it has not been reviewed. An admin can approve it in Stanchit.');
    expect(result.line).toEqual(line({ folder: "~/elsewhere", tool: "delete_entities" }));
  });

  it("denies a denied server, and in report-only records what it would have done and allows", async () => {
    await write(policyFile(), list("denied-only", [approved(KEYS.myTools, ["search"], { decision: "denied" })]));
    const result = await run(event("mcp__my_tools__search"));
    expect(denied(result)).toContain("your organization has denied this server");
    expect(result.line).toEqual(line({ server: "my.tools", tool: "search", reason: "denied-server", folder: "~/code/web" }));

    await write(policyFile(), list("report-only", [approved(KEYS.myTools, ["search"], { decision: "denied" })]));
    expect(await run(event("mcp__my_tools__search"))).toEqual({ output: undefined, line: line({ server: "my.tools", tool: "search", decision: "would-deny", reason: "denied-server" }) });
  });

  it("keys a remote server without the query its config writes", async () => {
    await write(policyFile(), list("approved-only", [approved(KEYS.gateway, ["charge"], { decision: "pending" })]));
    const result = await run(event("mcp__gateway__charge"));
    expect(denied(result)).toContain("not approved in your organization yet");
    expect(result.line?.reason).toBe("not-approved");
  });

  it("puts a name to the server Claude Code had for the folder: the project's in ~/.claude.json over .mcp.json over the person's own", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.localMemory, ["read_graph"])]));
    // In the project, `memory` is the one ~/.claude.json keeps for it.
    expect((await run(event("mcp__memory__read_graph"))).output).toBeUndefined();
    // A subfolder of it too.
    expect((await run(event("mcp__memory__read_graph", { cwd: join(web, "src") }))).output).toBeUndefined();
    // Anywhere else, the person's own, which the list does not hold.
    expect(denied(await run(event("mcp__memory__read_graph", { cwd: join(home, "code", "other") })))).toContain("pins this server");
    // The project's own .mcp.json, for a name nothing nearer defines; counted under the folder that defines it.
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.docs, ["search"])]));
    const docs = await run(event("mcp__docs__fetch", { cwd: join(web, "src") }));
    expect(denied(docs)).toContain('"docs"');
    expect(docs.line?.folder).toBe("~/code/web");
  });

  it("reads only the scope Claude Code names in mcp_server, by the server's own name", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.projectMemory, ["read_graph"]), approved(KEYS.memory, ["read_graph"])]));
    expect((await run(event("mcp__memory__read_graph", { mcp_server: { name: "memory", source: "project" } }))).output).toBeUndefined();
    expect((await run(event("mcp__memory__read_graph", { mcp_server: { name: "memory", source: "user" } }))).output).toBeUndefined();
    // The project's entry in ~/.claude.json is remote, and the list does not hold it.
    expect(denied(await run(event("mcp__memory__read_graph", { mcp_server: { name: "memory", source: "local" } })))).toContain("pins this server");
    // A name with characters Claude Code writes as `_`, matched by the name itself.
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.myTools, ["search"])]));
    expect((await run(event("mcp__my_tools__search", { mcp_server: { name: "my.tools", source: "user" } }))).output).toBeUndefined();
  });

  it("takes the folder the session started in over where its shell has moved", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.webDb, ["query"])]));
    setEnv({ CLAUDE_PROJECT_DIR: web });
    expect((await run(event("mcp__web-db__query", { cwd: join(home, "elsewhere") }))).output).toBeUndefined();
  });

  it("never names an argument in what it prints or records", async () => {
    await write(policyFile(), list("denied-and-unpinned", []));
    const result = await run(event("mcp__memory__read_graph"));
    expect(JSON.stringify(result)).not.toContain("SELECT secret");
    expect(Object.keys(result.line!).sort()).toEqual(["client", "day", "decision", "folder", "reason", "server", "tool"]);
  });
});

describe("a call it cannot decide", () => {
  it("leaves anything but an MCP tool alone at once", async () => {
    await write(policyFile(), list("denied-and-unpinned", [], { onUnknown: "deny" }));
    expect(await run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: web }))).toEqual({ output: undefined, line: undefined });
  });

  it("allows, and records, with no list on the machine", async () => {
    expect(await run(event("mcp__memory__read_graph"))).toEqual({ output: undefined, line: line({ decision: "allowed-unknown", reason: "no-list" }) });
  });

  it("does what the list says with a list older than its limit, and allows in report-only", async () => {
    const old = { generatedAt: "2026-12-20T10:00:00.000Z" };
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.localMemory, ["read_graph"])], old));
    expect(await run(event("mcp__memory__read_graph"))).toEqual({ output: undefined, line: line({ decision: "allowed-unknown", reason: "stale-list" }) });
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.localMemory, ["read_graph"])], { ...old, onUnknown: "deny" }));
    const result = await run(event("mcp__memory__read_graph"));
    expect(denied(result)).toContain("more than 168 hours old");
    expect(result.line).toEqual(line({ decision: "denied-unknown", reason: "stale-list" }));
    await write(policyFile(), list("report-only", [], { ...old, onUnknown: "deny" }));
    expect((await run(event("mcp__memory__read_graph"))).output).toBeUndefined();
  });

  it("does what the list says with a server not in the configs for the folder, and one from a source device push does not read", async () => {
    await write(policyFile(), list("denied-and-unpinned", [], { onUnknown: "deny" }));
    const ghost = await run(event("mcp__ghost__haunt"));
    expect(denied(ghost)).toContain("not in the MCP configs Stanchit reads for this folder");
    expect(ghost.line).toEqual(line({ server: "ghost", tool: "haunt", decision: "denied-unknown", reason: "unknown-server" }));
    const plugin = await run(event("mcp__plugin_github_github__search", { mcp_server: { name: "plugin:github:github", source: "plugin" } }));
    expect(plugin.line).toEqual(line({ server: "plugin:github:github", tool: "search", decision: "denied-unknown", reason: "unknown-server" }));
    await write(policyFile(), list("denied-and-unpinned", []));
    expect(await run(event("mcp__ghost__haunt"))).toEqual({ output: undefined, line: line({ server: "ghost", tool: "haunt", decision: "allowed-unknown", reason: "unknown-server" }) });
  });

  it("does what the list says with input it cannot read, and records nothing it cannot name", async () => {
    await write(policyFile(), list("denied-and-unpinned", [], { onUnknown: "deny" }));
    for (const input of ["{ not json", "[]", JSON.stringify({ tool_name: 7 }), ""]) {
      const result = await run(input);
      expect(denied(result)).toMatch(/^Stanchit could not check this MCP tool call, /);
      expect(result.line).toBeUndefined();
    }
    await rm(policyFile());
    expect(await run("{ not json")).toEqual({ output: undefined, line: undefined });
  });

  it("does what a list it cannot read says, when it says, and allows when it does not", async () => {
    await write(policyFile(), { version: 2, hook: { mode: "denied-only", onUnknown: "deny" } });
    expect(denied(await run(event("mcp__memory__read_graph")))).toMatch(/could not check/);
    await write(policyFile(), "{ broken");
    expect(await run(event("mcp__memory__read_graph"))).toEqual({ output: undefined, line: line({ decision: "allowed-unknown", reason: "error" }) });
  });

  it("does what the list says when its own work throws", async () => {
    await write(policyFile(), list("denied-and-unpinned", [], { onUnknown: "deny" }));
    faults.resolve = true;
    const result = await run(event("mcp__memory__read_graph"));
    expect(denied(result)).toMatch(/could not check/);
    expect(result.line).toEqual(line({ decision: "denied-unknown", reason: "error" }));
  });

  it("decides at its deadline when the input never ends, instead of hanging", async () => {
    await write(policyFile(), list("denied-and-unpinned", [], { onUnknown: "deny" }));
    const never: AsyncIterable<Buffer> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Buffer>>(() => {}) }) };
    const started = performance.now();
    const result = await claudeCodeHook(never, context({ deadlineMs: 100 }));
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(denied(result)).toMatch(/could not check/);
  });

  it("decides well inside the timeout policy export gives it", () => {
    expect(HOOK_DEADLINE_MS).toBeLessThanOrEqual(3_000);
  });
});

describe("the record", () => {
  it("is one line per decision, the day and names only, owner-only, appended", async () => {
    expect(appendHookLine(line({}))).toBeUndefined();
    expect(appendHookLine(line({ decision: "allowed-unknown", reason: "no-list" }))).toBeUndefined();
    const text = await readFile(hookLogPath(), "utf8");
    expect(text).toBe(`${JSON.stringify(line({}))}\n${JSON.stringify(line({ decision: "allowed-unknown", reason: "no-list" }))}\n`);
    expect(hookLogPath()).toBe(join(home, ".config", "stanchit", "hook.jsonl"));
    if (process.platform !== "win32") expect((await stat(hookLogPath())).mode & 0o777).toBe(0o600);
  });

  it("records a call under no folder when the folder is one a control plane would refuse", async () => {
    expect(appendHookLine(line({ folder: `~/${"d".repeat(1_000)}` }))).toBeUndefined();
    expect(appendHookLine(line({ folder: "~/bad\nfolder" }))).toBeUndefined();
    expect((await readFile(hookLogPath(), "utf8")).trim().split("\n").map((text) => JSON.parse(text) as HookLine)).toEqual([line({ folder: null }), line({ folder: null })]);
  });

  it("writes no line a control plane would refuse, and stops growing while device push sends nothing", async () => {
    expect(appendHookLine(line({ server: "bad\nname" }))).toMatch(/control character/);
    expect(appendHookLine({ ...line({}), decision: "blocked" as HookLine["decision"] })).toMatch(/refuse/);
    expect(appendHookLine({ ...line({}), reason: "policy" as HookLine["reason"] })).toMatch(/refuse/);
    expect(appendHookLine(line({ tool: "t".repeat(201) }))).toMatch(/too long/);
    await write(hookLogPath(), "x".repeat(MAX_PENDING_BYTES));
    expect(appendHookLine(line({}))).toMatch(/has not sent/);
    expect((await stat(hookLogPath())).size).toBe(MAX_PENDING_BYTES);
  });

  it("never throws when it cannot be kept", async () => {
    await write(join(home, ".config", "stanchit"), "a file where the folder should be");
    expect(appendHookLine(line({}))).toEqual(expect.any(String));
  });
});

describe("the command, as Claude Code runs it", () => {
  const hook = (input: string, args = ["hook", "claude-code"]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: CLI, input, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

  it("prints the deny alone on stdout and exits 0, and records it", async () => {
    await write(policyFile(), list("denied-and-unpinned", []));
    const result = hook(event("mcp__memory__read_graph"));
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(denied({ output: result.stdout.trim(), line: undefined })).toContain('"memory"');
    expect((await readFile(hookLogPath(), "utf8")).trim()).toBe(JSON.stringify(line({ day: new Date().toISOString().slice(0, 10), reason: "unpinned-tool" })));
  });

  it("prints nothing and exits 0 to leave a call to Claude Code", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.localMemory, ["read_graph"])]));
    const result = hook(event("mcp__memory__read_graph"));
    expect([result.status, result.stdout, result.stderr]).toEqual([0, "", ""]);
    const bash = hook(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }));
    expect([bash.status, bash.stdout]).toEqual([0, ""]);
  });

  it("exits 1, which Claude Code lets the call through on, when started for another client", () => {
    const result = hook(event("mcp__memory__read_graph"), ["hook", "cursor"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("stanchit hook claude-code");
  });
});

describe("how long it takes", () => {
  it("reports its time per call, in this process, without holding the suite to it", async () => {
    await write(policyFile(), list("denied-and-unpinned", [approved(KEYS.localMemory, ["read_graph"])]));
    const times: number[] = [];
    for (let index = 0; index < 25; index++) {
      const started = performance.now();
      await run(event("mcp__memory__read_graph"));
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    console.info(`stanchit hook claude-code, in process: median ${times[12]!.toFixed(1)} ms, slowest ${times[24]!.toFixed(1)} ms over 25 calls`);
    expect(times).toHaveLength(25);
  });
});
