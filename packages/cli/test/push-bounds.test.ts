/**
 * What `push` sends, within the control plane's limits on a reading's strings (its ingest schema:
 * a name 1 to 200 characters, a source file 500, a failure's name 200 and its reason 2,000).
 *
 * One string past them got the whole reading refused with a 400, every server in it unrecorded.
 * A failure's reason was bounded at 2,048 characters before what `boundReason` appends, and a
 * config file named with --config outside the project and the home directory is named by its
 * absolute path. What only labels a thing is cut to fit; a server's name and the project, which
 * the control plane knows things by, are refused here instead. Nothing printed locally is cut.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runPush } from "../src/commands/push";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { settingsNotFound } from "./helpers";

const WIRE = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT = 30_000;

interface SentBody {
  project: string;
  servers: Array<{ name: string; sourceFile: string; surface: { source: { file: string } } }>;
  unreachable: Array<{ server: string; reason: string }>;
}

let server: Server;
let origin = "";
const received: string[] = [];
let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};
// Every variable that would name the project, or make push ask a CI provider for a token.
const ENV = [
  "HOME",
  "GITHUB_ACTIONS",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "STANCHIT_ID_TOKEN",
  "BUILDKITE",
  "CIRCLECI",
  "GITHUB_REPOSITORY",
  "CI_PROJECT_PATH",
  "BITBUCKET_REPO_FULL_NAME",
  "BUILD_REPOSITORY_NAME",
  "CIRCLE_PROJECT_USERNAME",
  "CIRCLE_PROJECT_REPONAME",
  "BUILDKITE_REPO",
];

beforeAll(async () => {
  for (const name of ENV) saved[name] = process.env[name];
  for (const name of ENV.slice(1)) delete process.env[name];
  server = createServer((request, response) => {
    if (settingsNotFound(request, response)) return;
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push(body);
      response
        .writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ readingId: "0123456789abcdef", verdict: "clean", exitCode: 0, changes: [], decision: { blocked: false, reasons: [] }, url: `${origin}/r/1` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "stanchit-push-bounds-")));
  root = join(base, "project");
  await mkdir(root);
  process.env["HOME"] = join(base, "home");
  received.length = 0;
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function servers(definitions: Record<string, unknown>, file = join(root, ".mcp.json")): Promise<void> {
  await writeFile(file, JSON.stringify({ mcpServers: definitions }), "utf8");
}

const wire = { command: process.execPath, args: [WIRE] };

function push(overrides: { configFiles?: string[]; project?: string | null; projectRoot?: string; targets?: boolean } = {}) {
  const projectRoot = overrides.projectRoot ?? root;
  return runPush({
    projectRoot,
    lockPath: join(projectRoot, "mcp.lock"),
    configFiles: overrides.configFiles ?? [],
    timeoutMs: TIMEOUT,
    allowUnreachable: false,
    format: "human",
    provenance: false,
    apiUrl: origin,
    token: "stch_test",
    ...(overrides.targets === undefined ? {} : { targets: overrides.targets }),
    ...(overrides.project === null ? {} : { project: overrides.project ?? "web" }),
  });
}

/** Runs push with stdout and stderr captured, colour removed. */
async function captured(run: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
  try {
    const code = await run();
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    return { code, stderr: err.join("").replace(/\x1b\[[0-9;]*m/g, "") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

const sent = (): SentBody => {
  expect(received).toHaveLength(1);
  return JSON.parse(received[0]!) as SentBody;
};

describe("what a config says its server reaches", () => {
  it(
    "goes beside the server: where a variable points only when asked, never its password, and never in the lock entry",
    async () => {
      const password = ["hunter", "2"].join("");
      await servers({ db: { ...wire, env: { DATABASE_URL: `postgres://app:${password}@prod-db.internal:5432/orders` } }, plain: wire });
      const access = () => Object.fromEntries((JSON.parse(received.at(-1)!) as { servers: Array<{ name: string; access?: unknown }> }).servers.map((server) => [server.name, server.access]));

      expect((await captured(() => push())).code).toBe(EXIT_CLEAN);
      expect(access()).toEqual({ db: undefined, plain: undefined });
      expect((await captured(() => push({ targets: true }))).code).toBe(EXIT_CLEAN);
      expect(access()).toEqual({ db: { targets: [{ variable: "DATABASE_URL", address: "postgres://prod-db.internal:5432/orders" }] }, plain: undefined });
      expect(received.join("")).not.toContain(password);
      expect(JSON.stringify((JSON.parse(received.at(-1)!) as SentBody).servers.map((server) => server.surface))).not.toContain("prod-db.internal");
    },
    TIMEOUT,
  );
});

describe("what only labels a thing is cut to the control plane's limit", () => {
  it(
    "cuts an unreachable server's name to 200 characters, and prints it whole",
    async () => {
      const name = `s${"e".repeat(249)}`;
      // A WebSocket server cannot be audited, so it is reported unreachable under its name.
      await servers({ [name]: { type: "websocket", url: "ws://example.invalid/mcp" } });

      const run = await captured(() => push());
      expect(run.code).toBe(EXIT_CLEAN);
      const [failure] = sent().unreachable;
      expect(failure!.server).toBe(`${name.slice(0, 199)}…`);
      expect(failure!.server).toHaveLength(200);
      expect(run.stderr).toContain(`not read: ${name} could not be reached`);
    },
    TIMEOUT,
  );

  it(
    "cuts the path a config file that could not be read is named by",
    async () => {
      // Outside the project and the home directory, so it is named by its absolute path.
      const config = join(base, "elsewhere", "d".repeat(220), "mcp.json");

      const run = await captured(() => push({ configFiles: [config] }));
      expect(run.code).toBe(EXIT_CLEAN);
      const [failure] = sent().unreachable;
      expect(config.length).toBeGreaterThan(200);
      // A file has no transport to send, so nothing in the control plane can accept it; it says it is a file.
      expect(failure).toEqual({ server: `${config.slice(0, 199)}…`, reason: "no such file; it was named with --config", cause: "unreachable", file: true });
    },
    TIMEOUT,
  );

  it(
    "cuts a reason to 2,000 characters, saying how much was left out",
    async () => {
      // Every placeholder it cannot fill is named in the reason, which is kept to 2,048 characters and a count.
      const args = Array.from({ length: 150 }, (_, index) => `\${STANCHIT_TEST_UNSET_${String(index).padStart(3, "0")}}`);
      await servers({ placeholders: { command: process.execPath, args } });

      const run = await captured(() => push());
      expect(run.code).toBe(EXIT_CLEAN);
      const [failure] = sent().unreachable;
      expect(failure!.server).toBe("placeholders");
      expect(failure!.reason.length).toBeGreaterThan(1_900);
      expect(failure!.reason.length).toBeLessThanOrEqual(2_000);
      expect(failure!.reason).toMatch(/ … \(\d+ more characters\)$/);
    },
    TIMEOUT,
  );

  it(
    "cuts a source file past 500 characters, and leaves the pinned entry as it is",
    async () => {
      const dir = join(base, "elsewhere", "a".repeat(200), "b".repeat(200), "c".repeat(200));
      await mkdir(dir, { recursive: true });
      const config = join(dir, "mcp.json");
      await servers({ wire }, config);

      const run = await captured(() => push({ configFiles: [config] }));
      expect(run.code).toBe(EXIT_CLEAN);
      const [entry] = sent().servers;
      expect(entry!.sourceFile).toBe(`${config.slice(0, 499)}…`);
      expect(entry!.surface.source.file).toBe(config);
    },
    TIMEOUT,
  );
});

describe("what the control plane knows a thing by is refused here, before sending", () => {
  it(
    "refuses a server named with more than 200 characters",
    async () => {
      const name = `w${"i".repeat(200)}`;
      await servers({ [name]: wire });

      const run = await captured(() => push());
      expect(run.code).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toContain(`push refused: The server name ${name.slice(0, 80)}… is 201 characters, and a control plane accepts 1 to 200. Rename it in .mcp.json. Nothing was sent.`);
      expect(received).toHaveLength(0);
    },
    TIMEOUT,
  );

  it(
    "refuses a server with an empty name",
    async () => {
      await servers({ "": wire });

      const run = await captured(() => push());
      expect(run.code).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toContain("push refused: A server has an empty name, and a control plane accepts 1 to 200. Rename it in .mcp.json. Nothing was sent.");
      expect(received).toHaveLength(0);
    },
    TIMEOUT,
  );

  it(
    "refuses a project named by a folder longer than 200 characters, and asks for --project",
    async () => {
      const folder = join(base, "p".repeat(210));
      await mkdir(folder);
      await servers({ wire }, join(folder, ".mcp.json"));

      const run = await captured(() => push({ projectRoot: folder, project: null }));
      expect(run.code).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toContain("push refused: this folder's name, the project when nothing else names it, is 210 characters, and a control plane accepts at most 200. Pass --project. Nothing was sent.");
      expect(received).toHaveLength(0);

      // The same folder with --project is sent as usual.
      expect((await captured(() => push({ projectRoot: folder }))).code).toBe(EXIT_CLEAN);
      expect(sent().project).toBe("web");
    },
    TIMEOUT,
  );
});
