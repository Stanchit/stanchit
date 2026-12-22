/**
 * The same commit checked out with CRLF line endings.
 *
 * Found in an audit: file pins, preloads and a runner's script were hashed as raw bytes, and Git
 * for Windows checks text out with CRLF by default (`core.autocrlf=true`). A lock made there failed
 * on Linux CI with `server.artifact.changed` for code nobody had touched, and one made on Linux
 * failed there. Text is now hashed with CRLF read as LF; a file with a NUL byte, which Git never
 * converts, is still hashed as its bytes.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import { runReview } from "../src/commands/review";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { hashRegularFile } from "../src/lock/files";
import { readLockfile, writeLockfile } from "../src/lock/io";
import { hashTree } from "../src/plugins/tree";
import { serverIn } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;
const importsFixture = `// the server\nawait import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "stanchit-crlf-"));
  dirs.push(root);
  return root;
}

const sha256 = (bytes: Buffer | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const crlf = (text: string) => text.replace(/\n/g, "\r\n");

async function hashOf(root: string, name: string, content: Buffer | string, pinned?: string): Promise<string> {
  await writeFile(join(root, name), content);
  const read = await hashRegularFile(join(root, name), undefined, pinned);
  if (!("integrity" in read)) throw new Error(read.problem);
  return read.integrity;
}

describe("hashing a file", () => {
  it("gives an LF file the hash of its bytes, as every lock already holds", async () => {
    const root = await workspace();
    const text = "line one\nline two\r and a lone CR\n";
    expect(await hashOf(root, "lf.js", text)).toBe(sha256(text));
  });

  it("gives a CRLF checkout of a text file the hash of the LF one", async () => {
    const root = await workspace();
    const text = "line one\nline two\n\nlast line without a break";
    expect(await hashOf(root, "crlf.js", crlf(text))).toBe(sha256(text));
  });

  it("reads a CRLF split across two reads, and a CR at a read's end with no LF after it", async () => {
    const root = await workspace();
    // The file is read 64 KiB at a time: put the CR of a CRLF, and then a lone CR, at the end of one.
    const split = `${"a".repeat(64 * 1024 - 1)}\r\nnext`;
    expect(await hashOf(root, "split.js", split)).toBe(sha256(split.replace("\r\n", "\n")));
    const lone = `${"a".repeat(64 * 1024 - 1)}\rnext`;
    expect(await hashOf(root, "lone.js", lone)).toBe(sha256(lone));
    expect(await hashOf(root, "end.js", "ends with a CR\r")).toBe(sha256("ends with a CR\r"));
  });

  it("hashes a file with a NUL byte as its bytes, where a CR is a real change", async () => {
    const root = await workspace();
    const binary = Buffer.from("\x7fELF\x00\x01\r\n\x02", "latin1");
    expect(await hashOf(root, "server", binary)).toBe(sha256(binary));
    expect(await hashOf(root, "server", binary)).not.toBe(await hashOf(root, "server-lf", Buffer.from("\x7fELF\x00\x01\n\x02", "latin1")));
  });

  it("keeps a pin of the CRLF bytes, as a lock from before holds, while the file still matches it", async () => {
    const root = await workspace();
    const text = crlf("a\nb\n");
    expect(await hashOf(root, "x.js", text, sha256(text))).toBe(sha256(text));
    expect(await hashOf(root, "x.js", text, sha256("something else"))).toBe(sha256("a\nb\n"));
  });
});

/*
 * A shell keeps the CR of a CRLF as part of the line: `break\r` is a command that does not exist,
 * and `fi\r` leaves the `if` open. So a script a shell runs means something else once only its line
 * endings change, and it was hashed as though it did not: an edit to its line endings alone
 * compared clean, for a file pin and for a plugin's file alike. Found in a security review.
 */
describe("a script a shell runs", () => {
  const script = "#!/bin/bash\nfor f in a b; do echo \"$f\"; break\ndone\n";

  it.each([
    ["run.sh", script],
    ["run.SH", script],
    ["start.bash", "for f in a b; do break\ndone\n"],
    ["start", script],
    ["start", "#!/usr/bin/env bash\nbreak\n"],
    ["start", "#!/usr/bin/env -S bash -e\nbreak\n"],
    ["start", "#! /bin/sh\nexit 0\n"],
  ])("%s is hashed as its bytes, so CRLF and LF differ", async (name, text) => {
    const root = await workspace();
    expect(await hashOf(root, name, crlf(text))).toBe(sha256(crlf(text)));
    expect(await hashOf(root, name, crlf(text))).not.toBe(await hashOf(root, name, text));
  });

  it("is not matched to a pin of its text with LF, as a lock from before holds", async () => {
    const root = await workspace();
    expect(await hashOf(root, "run.sh", crlf(script), sha256(script))).toBe(sha256(crlf(script)));
  });

  it("leaves a file another program runs hashed as text", async () => {
    const root = await workspace();
    for (const [name, text] of [["server.js", "#!/usr/bin/env node\nconsole.log(1)\n"], ["start", "#!/usr/bin/env python3\nprint(1)\n"], ["bashful.txt", "#!/bin/bashful\n"]] as const) {
      expect(await hashOf(root, name, crlf(text))).toBe(sha256(text));
    }
  });

  it("is pinned in a plugin by its bytes, by its name or its #! line", async () => {
    const file = (path: string, text: string) => ({ path, kind: "file" as const, size: Buffer.byteLength(text), read: async () => Buffer.from(text) });
    const lf = await hashTree([file("scripts/run.sh", script), file("hooks/check", script), file("skills/x/SKILL.md", "a\nb\n")]);
    const windows = await hashTree([file("scripts/run.sh", crlf(script)), file("hooks/check", crlf(script)), file("skills/x/SKILL.md", crlf("a\nb\n"))]);
    expect(windows.files["scripts/run.sh"]).not.toBe(lf.files["scripts/run.sh"]);
    expect(windows.files["hooks/check"]).not.toBe(lf.files["hooks/check"]);
    expect(windows.files["skills/x/SKILL.md"]).toBe(lf.files["skills/x/SKILL.md"]);
  });
});

describe("a project checked out with CRLF", () => {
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

  /** `node -r ./hook.cjs ./server.mjs`: a file pin and a preload, written with the line endings asked for. */
  async function project(endings: (text: string) => string): Promise<string> {
    const root = await workspace();
    await writeFile(join(root, "server.mjs"), endings(importsFixture), "utf8");
    await writeFile(join(root, "hook.cjs"), endings("// approved\n// hook\n"), "utf8");
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: process.execPath, args: ["-r", "./hook.cjs", "./server.mjs"] } } }), "utf8");
    return root;
  }

  async function convert(root: string, endings: (text: string) => string): Promise<void> {
    for (const name of ["server.mjs", "hook.cjs"]) await writeFile(join(root, name), endings((await readFile(join(root, name), "utf8")).replace(/\r\n/g, "\n")), "utf8");
  }

  it(
    "passes check against a lock made from LF files, and the other way round",
    async () => {
      const root = await project((text) => text);
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      await convert(root, crlf);
      const onWindows = await run(root, () => runCheck(options(root)));
      expect(onWindows.output).not.toContain("server.artifact.changed");
      expect(onWindows.result).toBe(EXIT_CLEAN);

      const windows = await project(crlf);
      expect((await run(windows, () => runInit(options(windows)))).result).toBe(EXIT_CLEAN);
      await convert(windows, (text) => text);
      expect((await run(windows, () => runCheck(options(windows)))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT_MS * 4,
  );

  it(
    "still fails check when a line changes",
    async () => {
      const root = await project(crlf);
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      await writeFile(join(root, "hook.cjs"), crlf("// approved\n// hook, changed\n"), "utf8");
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("hook.cjs (changed)");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "keeps passing check with a lock that pinned a CRLF checkout's bytes, until review writes today's pin",
    async () => {
      const root = await project(crlf);
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      // The lock as an earlier release wrote it on this checkout: the bytes' hashes. Outside the digest.
      const lock = await readLockfile(join(root, "mcp.lock"));
      const entry = serverIn(lock, "local")!;
      const bytes = async (name: string) => sha256(await readFile(join(root, name)));
      lock.subjects["local"] = { ...entry, provenance: { ...entry.provenance!, integrity: await bytes("server.mjs") }, launch: { ...entry.launch, files: { "hook.cjs": await bytes("hook.cjs") } } };
      await writeLockfile(join(root, "mcp.lock"), lock);

      expect((await run(root, () => runCheck(options(root)))).result).toBe(EXIT_CLEAN);
      expect((await run(root, () => runReview({ ...options(root), acceptAll: true }))).result).toBe(EXIT_CLEAN);
      const today = serverIn(await readLockfile(join(root, "mcp.lock")), "local")!;
      expect(today.provenance?.integrity).toBe(sha256(importsFixture));
      expect(today.launch?.files).toEqual({ "hook.cjs": sha256("// approved\n// hook\n") });
      await convert(root, (text) => text);
      expect((await run(root, () => runCheck(options(root)))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT_MS * 5,
  );
});
