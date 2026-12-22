/**
 * A server pinned by the hash of a local file.
 *
 * Found in an audit. ENGINE-2: a pinned file that could no longer be read made the server
 * "unverified" and `check` exited 0, while node ran `server.js.js` (its fallback when `server.js` is
 * missing) or `server.js/index.js` (when it is a directory). CLIEXEC-8: the read itself was
 * unbounded, so a FIFO held the audit past its timeout and `/dev/zero` read until memory ran out.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { captureAll } from "../src/audit";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { runReview } from "../src/commands/review";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { hashRegularFile, readRegularFileSync } from "../src/lock/files";
import { readLockfile, writeLockfile } from "../src/lock/io";
import { serverIn } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;
const importsFixture = `await import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "stanchit-file-pin-"));
  dirs.push(root);
  return root;
}

async function configure(root: string, servers: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
}

function options(root: string, overrides: Partial<CommonOptions> = {}): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format: "human", provenance: true, ...overrides };
}

async function run<T>(root: string, body: () => Promise<T>): Promise<{ result: T; output: string }> {
  const previousHome = process.env["HOME"];
  process.env["HOME"] = join(root, "no-home");
  const writes = [process.stdout, process.stderr].map((stream) => stream.write.bind(stream));
  let output = "";
  const capture = ((chunk: string | Uint8Array) => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
  try {
    return { result: await body(), output };
  } finally {
    process.stdout.write = writes[0]!;
    process.stderr.write = writes[1]!;
    if (previousHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = previousHome;
  }
}

describe("a pinned file the runtime would resolve to something else", () => {
  /** `node ./server.js`, pinned, then the pull request's substitution. The surface does not move. */
  async function substituted(substitute: (root: string) => Promise<void>): Promise<{ result: number; output: string }> {
    const root = await workspace();
    await writeFile(join(root, "server.js"), importsFixture, "utf8");
    await configure(root, { local: { command: process.execPath, args: ["./server.js"] } });
    expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
    expect(serverIn(await readLockfile(join(root, "mcp.lock")), "local")?.provenance).toMatchObject({ ecosystem: "file", name: "server.js" });

    await rm(join(root, "server.js"), { recursive: true });
    await substitute(root);
    return run(root, () => runCheck(options(root)));
  }

  it(
    "fails check when server.js is replaced by server.js.js, which node runs in its place",
    async () => {
      const check = await substituted((root) => writeFile(join(root, "server.js.js"), `// substituted\n${importsFixture}`, "utf8"));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("server.artifact.changed");
      expect(check.output).toContain("server.js does not exist");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "fails check when server.js becomes a directory, whose index.js node runs",
    async () => {
      const check = await substituted(async (root) => {
        await mkdir(join(root, "server.js"));
        await writeFile(join(root, "server.js", "index.js"), `// substituted\n${importsFixture}`, "utf8");
      });
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("server.js is a directory");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "calls a file that was never pinned unverified, with the reason, rather than a change",
    async () => {
      const root = await workspace();
      await mkdir(join(root, "server.js"));
      await writeFile(join(root, "server.js", "index.js"), importsFixture, "utf8");
      await configure(root, { local: { command: process.execPath, args: ["./server.js"] } });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_CLEAN);
      expect(check.output).toContain("Could not establish what 1 server(s) run");
      expect(check.output).toContain("server.js is a directory");
    },
    TIMEOUT_MS * 3,
  );
});

describe("reading a file the configuration names", () => {
  it("refuses a device, a symlink to one, and a directory, without reading them", async () => {
    const root = await workspace();
    expect(await hashRegularFile("/dev/zero")).toEqual({ problem: "is not a regular file" });
    await symlink("/dev/zero", join(root, "server.js"));
    expect(await hashRegularFile(join(root, "server.js"))).toEqual({ problem: "is not a regular file" });
    expect(await hashRegularFile(root)).toEqual({ problem: "is a directory" });
    expect(readRegularFileSync("/dev/zero")).toEqual({ problem: "is not a regular file" });
  });

  it("refuses a file larger than the limit", async () => {
    const root = await workspace();
    await writeFile(join(root, "big.bin"), Buffer.alloc(2048));
    expect(await hashRegularFile(join(root, "big.bin"), 1024)).toEqual({ problem: "is larger than 1 KB" });
    expect(await hashRegularFile(join(root, "big.bin"))).toMatchObject({ integrity: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
  });

  it.skipIf(process.platform === "win32")(
    "does not wait on a FIFO, which held init past its timeout",
    async () => {
      const root = await workspace();
      const fifo = join(root, "pipe.js");
      execFileSync("mkfifo", [fifo]);
      const started = Date.now();
      expect(await hashRegularFile(fifo)).toEqual({ problem: "is not a regular file" });

      // The whole audit: the server itself blocks opening the FIFO and is given up on at its deadline.
      await configure(root, { local: { command: process.execPath, args: ["./pipe.js"] } });
      const result = await captureAll({ projectRoot: root, timeoutMs: 2_000 });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(result.unreachable.map((failure) => failure.server)).toEqual(["local"]);
    },
    TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "does not wait on an envFile that is a FIFO, which is read before anything starts",
    async () => {
      const root = await workspace();
      execFileSync("mkfifo", [join(root, ".env")]);
      await mkdir(join(root, ".vscode"), { recursive: true });
      await writeFile(join(root, ".vscode", "mcp.json"), JSON.stringify({ servers: { local: { type: "stdio", command: process.execPath, args: ["./server.js"], envFile: "${workspaceFolder}/.env" } } }), "utf8");
      const result = await captureAll({ projectRoot: root, timeoutMs: 2_000 });
      expect(result.unreachable).toEqual([expect.objectContaining({ server: "local", reason: expect.stringContaining("is not a regular file") })]);
    },
    TIMEOUT_MS,
  );
});

/*
 * Provenance is outside every digest, so a lock with a server's `provenance` taken out reads back
 * cleanly, and the comparison of what runs had nothing to compare against: a different file behind
 * the server passed `check` and nothing said why. Found in a security review. Said, as a lock that
 * predates `launch` is, until `review` records what runs.
 */
describe("a lock that records no artifact for a server whose artifact this run established", () => {
  it(
    "is said by check on every run, and review records what runs",
    async () => {
      const root = await workspace();
      await writeFile(join(root, "server.js"), importsFixture, "utf8");
      await configure(root, { local: { command: process.execPath, args: ["./server.js"] } });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      const lock = await readLockfile(join(root, "mcp.lock"));
      const { provenance: _taken, ...without } = serverIn(lock, "local")!;
      await writeLockfile(join(root, "mcp.lock"), { ...lock, subjects: { local: without } });
      await writeFile(join(root, "server.js"), `// another file\n${importsFixture}`, "utf8");

      const noted = await run(root, () => runCheck(options(root)));
      expect(noted.output).toContain("mcp.lock records no artifact for 1 server(s) this run established one for (local)");

      const review = await run(root, () => runReview({ ...options(root), acceptAll: true }));
      expect(review.result).toBe(EXIT_CLEAN);
      expect(review.output).toContain("file server.js");
      expect(review.output).toContain("recorded what 1 server(s) run");
      expect(serverIn(await readLockfile(join(root, "mcp.lock")), "local")?.provenance).toMatchObject({ ecosystem: "file", name: "server.js" });

      const clean = await run(root, () => runCheck(options(root)));
      expect(clean.result).toBe(EXIT_CLEAN);
      expect(clean.output).not.toContain("records no artifact");
      await writeFile(join(root, "server.js"), `// a third file\n${importsFixture}`, "utf8");
      const changed = await run(root, () => runCheck(options(root)));
      expect(changed.result).toBe(EXIT_DRIFT);
      expect(changed.output).toContain("server.artifact.changed");
    },
    TIMEOUT_MS * 5,
  );
});
