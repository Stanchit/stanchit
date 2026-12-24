/**
 * `device push` and `device status`: a developer machine's own MCP configs, sent to a control plane
 * under the machine, read without starting anything and with no credential's value in what is sent
 * or kept.
 */
import { execFileSync } from "node:child_process";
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

/** What `os.hostname()` answers, when a test needs a machine name it cannot have. */
const machine = vi.hoisted(() => ({ hostname: undefined as string | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, hostname: () => machine.hostname ?? actual.hostname() };
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
  "STANCHIT_TOKEN",
  "STANCHIT_API_URL",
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

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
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
    expect(Object.keys(body)).toEqual(["device", "collectorVersion", "servers", "problems"]);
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
    });
    // A server of the person's own carries no project; one kept for a project carries it, with nothing of the folder read.
    const sent = body["servers"] as Array<Record<string, unknown>>;
    expect(sent.find((server) => server["name"] === "memory")).not.toHaveProperty("project");
    expect(sent.find((server) => server["name"] === "marker")?.["transport"]).toEqual(expect.objectContaining({ envKeys: ["GITHUB_TOKEN"] }));

    expect(run.stdout).toContain(`✓ sent 5 server(s) from ${hostname()} to ${origin}`);
    expect(run.stdout).toContain(`${origin}/devices/dev_01`);
    expect(run.stderr).toContain("not read: ~/.codeium/windsurf/mcp_config.json: not valid JSON");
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
    expect(kept).toEqual({ id: ids[0], createdAt: expect.any(String) });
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
    expect(second.stderr).not.toContain("nothing has been sent");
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
