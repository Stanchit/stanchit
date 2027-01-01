/**
 * `device push` and `device status`: a developer machine's own MCP configs, sent to a control plane
 * under the machine, read without starting anything and with no credential's value in what is sent
 * or kept.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { devicePath, lastSentPath, runDevice } from "../src/commands/device";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { VERSION } from "../src/lib/version";
import { lockTransport } from "../src/lock/build";
import { configured } from "./helpers";
import { assistant, prompt, result } from "./session-logs";

/** What `os.hostname()` answers, when a test needs a machine name it cannot have. */
const machine = vi.hoisted(() => ({ hostname: undefined as string | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, hostname: () => machine.hostname ?? actual.hostname() };
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/*
 * Shaped like real credentials, so that a redaction that only catches the obvious would let them
 * through. Built here, never written out whole, so no scanner takes this file for a leak.
 */
const ENV_TOKEN = ["ghp", "e".repeat(36)].join("_");
const HEADER_TOKEN = ["glpat", "h".repeat(20)].join("-");
const QUERY_TOKEN = ["sk", "live", "q".repeat(24)].join("_");
const PROJECT_TOKEN = ["ghp", "p".repeat(36)].join("_");
const SECRETS = [ENV_TOKEN, HEADER_TOKEN, QUERY_TOKEN, PROJECT_TOKEN];

/** Every variable that moves a client's file, unset, so the machine running the tests cannot. */
const LOCATIONS = [
  "XDG_CONFIG_HOME",
  "FLATPAK_XDG_CONFIG_HOME",
  "VSCODE_PORTABLE",
  "VSCODE_APPDATA",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "KIRO_HOME",
  "CLINE_MCP_SETTINGS_PATH",
  "CLINE_DATA_DIR",
  "CLINE_DIR",
  "COPILOT_HOME",
  "APPDATA",
  "CLAUDE_CONFIG_DIR",
  "STANCHIT_TOKEN",
  "STANCHIT_API_URL",
  "STANCHIT_USAGE",
];

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

let server: Server;
let origin = "";
const received: Received[] = [];
let answer: { status: number; body: unknown } = { status: 201, body: {} };
/*
 * The runtime hook's list, asked for after each reading (`device-policy.test.ts` answers it). Here,
 * as a control plane from before the hook answers it: not found. Its requests are kept apart, so
 * `received` holds the readings alone.
 */
const policyRequests: Received[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method === "GET" && request.url === "/api/v1/devices/policy") {
        policyRequests.push({ method: request.method, url: request.url, headers: request.headers, body });
        response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
        return;
      }
      received.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let root = "";
let home = "";
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];

function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stanchit-device-"));
  dirs.push(root);
  home = join(root, "home");
  await mkdir(home, { recursive: true });
  // A home of its own, and this tool's config home in it, which is where both records are kept.
  setEnv({ ...Object.fromEntries(LOCATIONS.map((name) => [name, undefined])), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") });
  answer = { status: 201, body: { deviceId: "dev_01", servers: 5, url: `${origin}/devices/dev_01` } };
});

afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  received.length = 0;
  policyRequests.length = 0;
  machine.hostname = undefined;
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function inHome(relative: string, content: unknown): Promise<void> {
  const path = join(home, ...relative.split("/"));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

/** What a run printed, colour removed, and its exit code. */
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

const push = (token = "stch_device_test") => capture(() => runDevice({ action: "push", apiUrl: origin, token, timeoutMs: 10_000 }));
const status = (json = false) => capture(() => runDevice({ action: "status", json, timeoutMs: 10_000 }));

/** Where the stdio server below would leave its mark if anything started it. */
const marker = () => join(root, "started");
const markerArgs = () => ["-e", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker()];

/** Claude Code's user file with servers of its own and for two projects, Cursor's, and a Windsurf file that will not parse. */
async function fixtures(): Promise<void> {
  await inHome(".claude.json", {
    mcpServers: { memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } },
    // Where `claude mcp add` writes by default: each project's servers, keyed by its folder.
    projects: {
      [join(home, "code", "web")]: { allowedTools: [], mcpServers: { "web-db": { command: "npx", args: ["-y", "web-db"], env: { DB_TOKEN: PROJECT_TOKEN } } } },
      [join(home, "code", "api")]: { mcpServers: { "api-docs": { type: "http", url: "https://docs.example.com/mcp" }, "api-socket": { type: "ws", url: "wss://docs.example.com/socket" } } },
      // A project Claude Code has opened with no server of its own.
      [join(home, "code", "empty")]: { allowedTools: [] },
    },
  });
  await inHome(".cursor/mcp.json", {
    mcpServers: {
      marker: { command: process.execPath, args: markerArgs(), env: { GITHUB_TOKEN: ENV_TOKEN } },
      remote: { url: `https://mcp.example.com/mcp?key=${QUERY_TOKEN}`, headers: { Authorization: `Bearer ${HEADER_TOKEN}` } },
      socket: { type: "ws", url: "wss://mcp.example.com/socket" },
    },
  });
  await inHome(".codeium/windsurf/mcp_config.json", "{ not json");
}

describe("device push", () => {
  it("sends each server the user configs define, as the contract says, with its transport as the lock writes it", async () => {
    await fixtures();
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("/api/v1/devices/reading");
    expect(request?.headers["authorization"]).toBe("Bearer stch_device_test");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["user-agent"]).toBe(`stanchit/${VERSION} (+https://github.com/Stanchit/stanchit)`);

    const body = JSON.parse(request?.body ?? "") as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["device", "collectorVersion", "servers", "problems", "usage"]);
    expect(body).toEqual({
      device: { id: expect.stringMatching(UUID_V4), hostname: hostname(), user: userInfo().username, os: process.platform },
      collectorVersion: VERSION,
      servers: [
        { name: "memory", client: "claude-code", file: "~/.claude.json", scope: "user", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } },
        {
          name: "web-db",
          client: "claude-code",
          file: "~/.claude.json",
          scope: "local",
          project: "~/code/web",
          transport: { type: "stdio", command: "npx", args: ["-y", "web-db"], envKeys: ["DB_TOKEN"] },
        },
        { name: "api-docs", client: "claude-code", file: "~/.claude.json", scope: "local", project: "~/code/api", transport: { type: "http", url: "https://docs.example.com/mcp" } },
        {
          name: "marker",
          client: "cursor",
          file: "~/.cursor/mcp.json",
          scope: "user",
          transport: JSON.parse(JSON.stringify(lockTransport(configured("marker", { type: "stdio", command: process.execPath, args: markerArgs(), env: { GITHUB_TOKEN: "" } })))),
        },
        {
          name: "remote",
          client: "cursor",
          file: "~/.cursor/mcp.json",
          scope: "user",
          transport: { type: "http", url: "https://mcp.example.com/mcp", headerKeys: ["Authorization"] },
        },
      ],
      problems: [
        { file: "~/.claude.json", reason: 'the server "api-socket" for the project ~/code/api was not read: WebSocket transport is not supported by the MCP specification or the SDK' },
        { file: "~/.cursor/mcp.json", reason: 'the server "socket" was not read: WebSocket transport is not supported by the MCP specification or the SDK' },
        { file: "~/.codeium/windsurf/mcp_config.json", reason: expect.stringMatching(/^not valid JSON/) },
      ],
      // No session log on this machine: the window, with no call in it.
      usage: { window: { from: expect.stringMatching(DAY), to: expect.stringMatching(DAY) }, rows: [], servers: [], unmatched: 0, problems: [] },
    });
    // A server of the person's own carries no project; one kept for a project carries it, with nothing of the folder read.
    const sent = body["servers"] as Array<Record<string, unknown>>;
    expect(sent.find((server) => server["name"] === "memory")).not.toHaveProperty("project");
    expect(sent.find((server) => server["name"] === "marker")?.["transport"]).toEqual(expect.objectContaining({ envKeys: ["GITHUB_TOKEN"] }));

    expect(run.stdout).toContain(`✓ sent 5 server(s) from ${hostname()} to ${origin}`);
    expect(run.stdout).toContain(`${origin}/devices/dev_01`);
    expect(run.stderr).toContain("not read: ~/.codeium/windsurf/mcp_config.json: not valid JSON");

    // After the reading, the runtime hook's list is asked for; a control plane without it changes nothing that is said.
    expect(policyRequests).toHaveLength(1);
    expect(policyRequests[0]?.headers["authorization"]).toBe("Bearer stch_device_test");
    expect(run.stdout).toBe(`✓ sent 5 server(s) from ${hostname()} to ${origin}\n  and 0 MCP tool call(s) counted from session logs, ${(body["usage"] as { window: { from: string } }).window.from} to ${(body["usage"] as { window: { to: string } }).window.to}\n  ${origin}/devices/dev_01\n`);
  });

  it("puts no credential's value in the request, the record or the output", async () => {
    await fixtures();
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    const kept = await readFile(lastSentPath(), "utf8");
    for (const secret of SECRETS) {
      expect(received[0]?.body).not.toContain(secret);
      expect(kept).not.toContain(secret);
      expect(run.stdout + run.stderr).not.toContain(secret);
    }
  });

  it("starts no server", async () => {
    await fixtures();
    expect((await push()).code).toBe(EXIT_CLEAN);
    expect(existsSync(marker())).toBe(false);
    // And the command would have left the mark had it been started, so its absence says something.
    execFileSync(process.execPath, markerArgs());
    expect(existsSync(marker())).toBe(true);
  });

  it("keeps one device id across runs, and says what it does only before the first send", async () => {
    await fixtures();
    const first = await push();
    const second = await push();
    expect([first.code, second.code]).toEqual([EXIT_CLEAN, EXIT_CLEAN]);
    const ids = received.map((request) => (JSON.parse(request.body) as { device: { id: string } }).device.id);
    expect(ids[0]).toMatch(UUID_V4);
    expect(ids[1]).toBe(ids[0]);
    const kept = JSON.parse(await readFile(devicePath(), "utf8")) as { id: string; createdAt: string };
    // And which notice it gave, so that a later version that reads more says so.
    expect(kept).toEqual({ id: ids[0], createdAt: expect.any(String), notice: 3 });
    expect(Number.isNaN(Date.parse(kept.createdAt))).toBe(false);

    // What it reads, by name; what it sends, and where; and where the copy is kept.
    expect(first.stderr).toContain("nothing has been sent from this machine yet");
    expect(first.stderr).toContain("~/.claude.json, ~/.cursor/mcp.json, ~/.codeium/windsurf/mcp_config.json");
    expect(first.stderr).toContain("environment values, header values");
    expect(first.stderr).toContain("with the servers ~/.claude.json keeps\n         for each project");
    expect(first.stderr).toContain("that project\n         folder's path");
    expect(first.stderr).toContain(`hostname (${hostname()}), the OS user (${userInfo().username})`);
    expect(first.stderr).toContain(`to     ${origin}`);
    expect(first.stderr).toContain("~/.config/stanchit/device-last-sent.json");
    // The session logs: what is read from them, and that only names and counts are sent.
    expect(first.stderr).toContain("and Claude Code's and Codex's session logs of the last 7 days (~/.claude/projects and ~/.codex/sessions and ~/.codex/archived_sessions),\n         for the MCP tools their agents called, with the project's own MCP config (.mcp.json, or\n         .codex/config.toml)");
    expect(first.stderr).toContain("the OS (" + process.platform + ") and a random device id;\n         and from the session logs only tool names and counts");
    expect(first.stderr).toContain("never a prompt, an argument, a result, a file's\n         content or the time of a call");
    expect(first.stderr).toContain("--no-usage, or STANCHIT_USAGE=off, leaves the session logs unread");
    expect(second.stderr).not.toContain("nothing has been sent");
    expect(second.stderr).not.toContain("Each time it runs");
  });

  it("keeps exactly what it sent, owner-only, and device status shows it", async () => {
    await fixtures();
    expect((await push()).code).toBe(EXIT_CLEAN);
    const kept = JSON.parse(await readFile(lastSentPath(), "utf8")) as Record<string, unknown>;
    expect(kept).toEqual({ sentAt: expect.any(String), api: origin, body: JSON.parse(received[0]?.body ?? ""), response: answer.body });
    if (process.platform !== "win32") {
      expect((await stat(lastSentPath())).mode & 0o777).toBe(0o600);
      expect((await stat(devicePath())).mode & 0o777).toBe(0o600);
    }

    const shown = await status();
    expect(shown.code).toBe(EXIT_CLEAN);
    const id = (kept["body"] as { device: { id: string } }).device.id;
    for (const text of [id, "dev_01", hostname(), userInfo().username, origin, `${origin}/devices/dev_01`, "5 server(s)", "claude-code", "~/.claude.json", "cursor", "~/.cursor/mcp.json"]) {
      expect(shown.stdout).toContain(text);
    }
    expect(shown.stdout).toMatch(/memory +stdio +npx -y @modelcontextprotocol\/server-memory/);
    expect(shown.stdout).toMatch(/remote +http +https:\/\/mcp\.example\.com\/mcp\n/);
    // A project's servers under a heading of their own, by the project.
    expect(shown.stdout).toMatch(/claude-code ~\/\.claude\.json\n +memory +stdio/);
    expect(shown.stdout).toMatch(/claude-code ~\/\.claude\.json · project ~\/code\/web\n +web-db +stdio +npx -y web-db/);
    expect(shown.stdout).toMatch(/claude-code ~\/\.claude\.json · project ~\/code\/api\n +api-docs +http +https:\/\/docs\.example\.com\/mcp/);
    expect(shown.stdout).toContain("3 problem(s)");
    expect(shown.stdout).toContain("~/.codeium/windsurf/mcp_config.json: not valid JSON");

    const json = await status(true);
    expect(json.code).toBe(EXIT_CLEAN);
    expect(JSON.parse(json.stdout)).toEqual(kept);
  });

  it("sends a server with a control character in it as a problem, and nothing a control plane would refuse", async () => {
    await inHome(".cursor/mcp.json", {
      mcpServers: {
        fine: { command: "npx", args: ["-y", "pkg"] },
        ["bell\u0007name"]: { command: "npx", args: ["-y", "pkg"] },
        broken: { command: "npx", args: ["-y", "first\nsecond"] },
      },
    });
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    const body = JSON.parse(received[0]!.body) as { servers: Array<{ name: string }>; problems: Array<{ file: string; reason: string }> };
    expect(body.servers.map((server) => server.name)).toEqual(["fine"]);
    expect(body.problems.map((problem) => problem.reason)).toEqual([
      expect.stringContaining("has a line break or other control character in its name or definition"),
      expect.stringContaining("has a line break or other control character in its name or definition"),
    ]);
    // Every string sent is one a control plane takes: no C0 or C1 control, no line separator.
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (typeof value === "object" && value !== null) Object.values(value).forEach(walk);
    };
    walk(body.problems);
    walk(body.servers);
    for (const text of strings) expect([...text].some((char) => { const code = char.codePointAt(0)!; return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029; })).toBe(false);
  });

  it("refuses more servers than a control plane takes, and sends nothing", async () => {
    await inHome(".cursor/mcp.json", { mcpServers: Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`server-${index}`, { command: "npx", args: ["-y", `pkg-${index}`] }])) });
    const run = await push();
    expect(run.code).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("define 501 servers, and a control plane accepts at most 500 in one reading. Nothing was sent.");
    expect(received).toHaveLength(0);
    expect(existsSync(lastSentPath())).toBe(false);
  });

  it("refuses a name longer than a control plane takes, rather than cutting it", async () => {
    await inHome(".cursor/mcp.json", { mcpServers: { ["n".repeat(201)]: { command: "npx", args: ["-y", "pkg"] } } });
    const run = await push();
    expect(run.code).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("is named with 201 characters in ~/.cursor/mcp.json, and a control plane accepts 1 to 200. Nothing was sent.");
    expect(received).toHaveLength(0);
  });

  it("refuses a project path longer than a control plane takes, rather than cutting it", async () => {
    await inHome(".claude.json", { projects: { [join(home, "p".repeat(1_000))]: { mcpServers: { db: { command: "npx", args: ["-y", "db"] } } } } });
    const run = await push();
    expect(run.code).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("in ~/.claude.json is 1002 characters, and a control plane accepts at most 1000. Nothing was sent.");
    expect(received).toHaveLength(0);
  });

  it("refuses a hostname longer than a control plane takes", async () => {
    machine.hostname = "h".repeat(256);
    const run = await push();
    expect(run.code).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("this machine's hostname is 256 characters, and a control plane accepts at most 255. Nothing was sent.");
    expect(received).toHaveLength(0);
  });

  it("sends nothing without a token, and names what is missing", async () => {
    const run = await capture(() => runDevice({ action: "push", apiUrl: origin, timeoutMs: 10_000 }));
    expect(run.code).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("device push needs a device token.");
    expect(received).toHaveLength(0);
  });

  it("says a refused token is the wrong kind, and keeps no record", async () => {
    await fixtures();
    answer = { status: 403, body: { error: { code: "forbidden", message: "this token cannot send device readings" } } };
    const run = await push();
    expect(run.code).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("device push failed: the control plane refused this token (403): this token cannot send device readings");
    expect(run.stderr).toContain("device push takes a device token, issued in the dashboard as one; a collector token is refused.");
    expect(existsSync(lastSentPath())).toBe(false);
    // Nothing has been sent yet, so the next run says what it does again.
    expect((await push()).stderr).toContain("nothing has been sent from this machine yet");
  });

  it("sends how often each MCP tool was called, from Claude Code's session logs, and no prompt, argument or result", async () => {
    await fixtures();
    const web = join(home, "code", "web");
    const when = new Date(Date.now() - 60_000).toISOString();
    const day = when.slice(0, 10);
    // What a session holds that must never leave the machine: built here, a credential among it.
    const PROMPT = ["summarise", "the", "board", "deck", "for", "q3"].join(" ");
    const ARGUMENT = ["sk", "live", "a".repeat(24)].join("_");
    const RESULT = ["revenue", "was", "4.2", "million"].join(" ");
    const CONTENT = ["BEGIN", "PRIVATE", "NOTES"].join("-");
    await inHome(
      ".claude/projects/-code-web/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b.jsonl",
      [
        prompt(when, web, PROMPT),
        assistant(when, web, [{ id: "toolu_1", name: "mcp__web-db__query", input: { sql: `select * from notes where key = '${ARGUMENT}'` } }], `The person asked: ${PROMPT}`),
        result(when, web, "toolu_1", `${RESULT}\n${CONTENT}`),
        assistant(when, web, [
          { id: "toolu_2", name: "mcp__memory__recall", input: { query: ARGUMENT } },
          { id: "toolu_3", name: "mcp__claude_ai_Notion__search", input: { query: PROMPT } },
          { id: "toolu_4", name: "mcp__web-db__query", input: { path: CONTENT } },
        ]),
        result(when, web, "toolu_4", CONTENT),
      ].join("\n"),
    );
    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    const body = JSON.parse(received[0]?.body ?? "") as { usage: unknown };
    expect(body.usage).toEqual({
      window: { from: expect.stringMatching(DAY), to: expect.stringMatching(DAY) },
      rows: [
        { day, client: "claude-code", project: "~/code/web", server: "memory", tool: "recall", calls: 1 },
        { day, client: "claude-code", project: "~/code/web", server: "web-db", tool: "query", calls: 2 },
      ],
      // Both are the person's own configs', so sent with the rest of theirs.
      servers: [],
      // The claude.ai connector, which no config on the machine names.
      unmatched: 1,
      problems: [],
    });
    expect(run.stdout).toMatch(/and 4 MCP tool call\(s\) counted from session logs, \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}, 1 of them to a server no config it read names/);

    // Kept as sent, and shown as counts.
    const kept = await readFile(lastSentPath(), "utf8");
    expect((JSON.parse(kept) as { body: { usage: unknown } }).body.usage).toEqual(body.usage);
    const shown = await status();
    expect(shown.stdout).toMatch(/4 MCP tool call\(s\) from session logs, \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2} \(UTC\)/);
    expect(shown.stdout).toMatch(/claude-code · project ~\/code\/web\n +memory +recall +1 call\(s\) on 1 day\(s\)\n +web-db +query +2 call\(s\) on 1 day\(s\)/);
    expect(shown.stdout).toContain("1 call(s) to a server no config it read names");
    const json = await status(true);

    // Nothing of what the session said, asked or was answered, anywhere.
    for (const text of [PROMPT, ARGUMENT, RESULT, CONTENT]) {
      expect(received[0]?.body).not.toContain(text);
      expect(kept).not.toContain(text);
      expect(run.stdout + run.stderr).not.toContain(text);
      expect(shown.stdout + shown.stderr).not.toContain(text);
      expect(json.stdout).not.toContain(text);
    }
    // Nor when the call was made, beyond its day.
    expect(received[0]?.body).not.toContain(when);
    expect(kept).not.toContain(when);
  });

  it("reads no session log and sends no usage with --no-usage, or STANCHIT_USAGE=off", async () => {
    await fixtures();
    const when = new Date(Date.now() - 60_000).toISOString();
    await inHome(".claude/projects/-code-web/0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c.jsonl", assistant(when, join(home, "code", "web"), [{ id: "toolu_1", name: "mcp__web-db__query" }]));
    const run = await capture(() => runDevice({ action: "push", apiUrl: origin, token: "stch_device_test", usage: false, timeoutMs: 10_000 }));
    expect(run.code).toBe(EXIT_CLEAN);
    expect(Object.keys(JSON.parse(received[0]?.body ?? "") as object)).toEqual(["device", "collectorVersion", "servers", "problems"]);
    expect(run.stderr).toContain("nothing has been sent from this machine yet");
    expect(run.stderr).toContain("it reads no session log (--no-usage or STANCHIT_USAGE=off)");
    expect(run.stderr).not.toContain("session logs of the last");
    expect(run.stdout).not.toContain("MCP tool call");
    expect(Object.keys((JSON.parse(await readFile(lastSentPath(), "utf8")) as { body: object }).body)).not.toContain("usage");
    expect((await status()).stdout).toContain("No tool calls were sent: no session log was read for this send.");

    setEnv({ STANCHIT_USAGE: "off" });
    expect((await push()).code).toBe(EXIT_CLEAN);
    expect(Object.keys(JSON.parse(received[1]?.body ?? "") as object)).toEqual(["device", "collectorVersion", "servers", "problems"]);
  });

  it("tells a machine that was told only of its configs that it now reads session logs, once", async () => {
    await fixtures();
    // As 0.34.0 left a machine: an id with no notice version, and a record of a send.
    const id = randomUUID();
    await mkdir(dirname(devicePath()), { recursive: true });
    await writeFile(devicePath(), `${JSON.stringify({ id, createdAt: "2026-12-24T09:00:00.000Z" }, null, 2)}\n`);
    await writeFile(lastSentPath(), JSON.stringify({ sentAt: "2026-12-24T09:00:00.000Z", api: origin, body: { device: { id, hostname: "h", user: "u", os: "darwin" }, collectorVersion: "0.34.0", servers: [], problems: [] } }));

    // Reading no more than before, it has nothing new to say.
    const unchanged = await capture(() => runDevice({ action: "push", apiUrl: origin, token: "stch_device_test", usage: false, timeoutMs: 10_000 }));
    expect(unchanged.stderr).not.toContain("Each time it runs");

    const told = await push();
    expect(told.code).toBe(EXIT_CLEAN);
    expect(told.stderr).toContain("note: stanchit device push now reads more than when it last said so: Claude Code's and Codex's session logs, and the MCP config of the projects agents worked in. Each time it runs, stanchit device push:");
    expect(told.stderr).not.toContain("nothing has been sent");
    expect(told.stderr).toContain("and Claude Code's and Codex's session logs of the last 7 days (~/.claude/projects and ~/.codex/sessions and ~/.codex/archived_sessions),\n         for the MCP tools their agents called, with the project's own MCP config (.mcp.json, or\n         .codex/config.toml)");
    expect(told.stderr).toContain("and from the session logs only tool names and counts");
    // The same device, now with the notice it was given.
    expect(JSON.parse(await readFile(devicePath(), "utf8"))).toEqual({ id, createdAt: "2026-12-24T09:00:00.000Z", notice: 3 });
    expect(received.map((request) => (JSON.parse(request.body) as { device: { id: string } }).device.id)).toEqual([id, id]);

    const again = await push();
    expect(again.code).toBe(EXIT_CLEAN);
    expect(again.stderr).not.toContain("Each time it runs");
  });

  it("sends a project's own server that an agent called, shows it, and says once that it now reads projects' configs", async () => {
    await fixtures();
    const id = randomUUID();
    await mkdir(dirname(devicePath()), { recursive: true });
    // As 0.35.0 to 0.37.0 left a machine: told of the session logs, and not of the projects.
    await writeFile(devicePath(), `${JSON.stringify({ id, createdAt: "2026-12-26T09:00:00.000Z", notice: 2 }, null, 2)}\n`);
    await writeFile(lastSentPath(), JSON.stringify({ sentAt: "2026-12-26T09:00:00.000Z", api: origin, body: { device: { id, hostname: "h", user: "u", os: "darwin" }, collectorVersion: "0.37.0", servers: [], problems: [] } }));
    await inHome("code/app/.mcp.json", { mcpServers: { tickets: { command: "npx", args: ["-y", "tickets-mcp"], env: { TICKETS_KEY: "k".repeat(30) } } } });
    const when = new Date(Date.now() - 60_000).toISOString();
    await inHome(".claude/projects/-code-app/0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d.jsonl", assistant(when, join(home, "code", "app"), [{ id: "toolu_1", name: "mcp__tickets__create" }]));

    const run = await push();
    expect(run.code).toBe(EXIT_CLEAN);
    expect(run.stderr).toContain("now reads more than when it last said so: Codex's session logs, and the MCP config of the projects agents worked in.");
    const { usage, servers } = JSON.parse(received[0]?.body ?? "") as { usage: { rows: unknown[]; servers: unknown[]; unmatched: number }; servers: Array<{ name: string }> };
    expect(usage.servers).toEqual([
      { name: "tickets", client: "claude-code", file: "~/code/app/.mcp.json", project: "~/code/app", transport: expect.objectContaining({ command: "npx", args: ["-y", "tickets-mcp"], envKeys: ["TICKETS_KEY"] }) },
    ]);
    expect(usage.unmatched).toBe(0);
    // Not one of the machine's own servers: the repository's reading is what lists it.
    expect(servers.map((server) => server.name)).not.toContain("tickets");
    expect(received[0]?.body).not.toContain("k".repeat(30));
    expect((await status()).stdout).toMatch(/1 of those servers from projects' own configs, sent with how each is reached\n +tickets ~\/code\/app\/\.mcp\.json +npx -y tickets-mcp/);

    expect((await push()).stderr).not.toContain("Each time it runs");
  });

  it("sends where variables point only when asked, without their secrets, and tells the person first", async () => {
    const SECRET = ["hunter", "2"].join("");
    await inHome(".claude.json", {
      mcpServers: {
        orders: { command: "npx", args: ["-y", "pg-mcp"], env: { DATABASE_URL: `postgres://app:${SECRET}@prod-db.internal:5432/orders?sslmode=require`, OTHER: "${OTHER}" } },
        github: { type: "http", url: "https://mcp.github.example/mcp", oauth: { clientId: "id", scopes: "repo read:org" } },
      },
    });
    const send = (targets: boolean) => capture(() => runDevice({ action: "push", apiUrl: origin, token: "stch_device_test", timeoutMs: 10_000, targets }));
    const accessOf = (index: number) => Object.fromEntries((JSON.parse(received[index]?.body ?? "") as { servers: Array<{ name: string; access?: unknown }> }).servers.map((server) => [server.name, server.access]));

    const first = await send(false);
    // The scopes are names the config writes to be read; an address is part of a value, and is not sent unasked.
    expect(accessOf(0)).toEqual({ orders: undefined, github: { scopes: ["read:org", "repo"] } });
    expect(received[0]?.body).not.toContain("prod-db");
    expect(first.stderr).not.toContain("--targets");

    const asked = await send(true);
    expect(asked.stderr).toContain("stanchit device push now also sends where the variables in your MCP configs point. Each time it runs");
    expect(asked.stderr).toContain("never its user, password, path or query");
    expect(accessOf(1)["orders"]).toEqual({ targets: [{ variable: "DATABASE_URL", address: "postgres://prod-db.internal:5432/orders" }] });
    expect(received[1]?.body).not.toContain(SECRET);
    expect(await readFile(lastSentPath(), "utf8")).not.toContain(SECRET);
    // Told once.
    expect((await send(true)).stderr).not.toContain("Each time it runs");
  });

  it("is a usage error without push or status", async () => {
    expect((await capture(() => runDevice({ action: "list", timeoutMs: 10_000 }))).code).toBe(EXIT_INCOMPLETE);
    const bare = await capture(() => runDevice({ action: undefined, timeoutMs: 10_000 }));
    expect(bare.code).toBe(EXIT_INCOMPLETE);
    expect(bare.stderr).toContain("device needs a command.");
  });
});

describe("device status", () => {
  it("says nothing has been sent, and exits 0, before the first send", async () => {
    const shown = await status();
    expect(shown.code).toBe(EXIT_CLEAN);
    expect(shown.stdout).toContain("Nothing has been sent from this machine by stanchit device push.");
    const json = await status(true);
    expect(json.code).toBe(EXIT_CLEAN);
    expect(JSON.parse(json.stdout)).toBeNull();
  });
});
