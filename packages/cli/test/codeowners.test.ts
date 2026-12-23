/**
 * Who owns `mcp.lock` by the repository's CODEOWNERS, and `push` sending it.
 *
 * The pattern cases are the ones GitHub's documentation gives for its own syntax, so the owners
 * named here are the ones GitHub would ask for a review of the same path.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runPush } from "../src/commands/push";
import { glob, lockOwners, matches, ownersFor } from "../src/lib/codeowners";
import { settingsNotFound } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const dirs: string[] = [];

async function repository(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "stanchit-codeowners-"));
  dirs.push(root);
  await mkdir(join(root, ".git"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
  return root;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("a pattern", () => {
  it.each([
    // GitHub's examples.
    ["*", "mcp.lock", true],
    ["*", "apps/web/mcp.lock", true],
    ["*.js", "src/index.js", true],
    ["*.js", "mcp.lock", false],
    ["/build/logs/", "build/logs/mcp.lock", true],
    ["/build/logs/", "build/logs/deep/mcp.lock", true],
    ["/build/logs/", "other/build/logs/mcp.lock", false],
    ["docs/*", "docs/mcp.lock", true],
    ["docs/*", "docs/build-app/mcp.lock", false],
    ["apps/", "apps/mcp.lock", true],
    ["apps/", "services/apps/web/mcp.lock", true],
    ["/docs/", "docs/a/b/mcp.lock", true],
    ["**/logs", "deeply/nested/logs/mcp.lock", true],
    ["/scripts/", "scripts/mcp.lock", true],
    // The README's own line: a bare name matches every lock in the repository.
    ["mcp.lock", "mcp.lock", true],
    ["mcp.lock", "services/api/mcp.lock", true],
    ["/mcp.lock", "services/api/mcp.lock", false],
    ["services/*/mcp.lock", "services/api/mcp.lock", true],
    ["services/**/mcp.lock", "services/a/b/mcp.lock", true],
    ["services/**/mcp.lock", "services/mcp.lock", true],
    ["?cp.lock", "mcp.lock", true],
    ["/apps/web", "apps/web/mcp.lock", true],
    ["/apps/we", "apps/web/mcp.lock", false],
    // Negation is not CODEOWNERS syntax.
    ["!mcp.lock", "mcp.lock", false],
  ])("%s covers %s: %s", (pattern, path, expected) => {
    expect(matches(pattern, path)).toBe(expected);
  });

  it("matches in time proportional to the pattern and the path, whatever the repository wrote", () => {
    const started = performance.now();
    expect(glob(`${"*a".repeat(2_000)}b`, "a".repeat(2_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("the owners of a path", () => {
  it("are the last matching line's, as written, in order, without duplicates", () => {
    const text = ["*        @acme/everyone", "mcp.lock @acme/platform @alice alice@acme.example @alice", "/docs/   @acme/docs"].join("\n");
    expect(ownersFor(text, "apps/web/mcp.lock")).toEqual(["@acme/platform", "@alice", "alice@acme.example"]);
    expect(ownersFor(text, "README.md")).toEqual(["@acme/everyone"]);
  });

  it("are nobody when the last matching line names nobody", () => {
    expect(ownersFor("*  @acme/everyone\n/apps/web/", "apps/web/mcp.lock")).toEqual([]);
  });

  it("skips comments, reads an escaped #, and ignores words that are not owners", () => {
    const text = ["# Who approves what agents reach", "\\#odd.lock @acme/odd # trailing note", "mcp.lock @acme/platform not-an-owner"].join("\n");
    expect(ownersFor(text, "#odd.lock")).toEqual(["@acme/odd"]);
    expect(ownersFor(text, "mcp.lock")).toEqual(["@acme/platform"]);
  });

  it("reads GitLab's sections together, each with its last match and its defaults", () => {
    const text = [
      "*.lock @acme/everyone",
      "[Platform] @acme/platform",
      "mcp.lock",
      "^[Security][2] @acme/security",
      "/apps/ @acme/appsec",
      "mcp.lock",
    ].join("\n");
    expect(ownersFor(text, "apps/web/mcp.lock")).toEqual(["@acme/everyone", "@acme/platform", "@acme/security"]);
  });

  it("are cut to what a control plane takes", () => {
    const many = Array.from({ length: 80 }, (_, index) => `@acme/team-${index}`).join(" ");
    expect(ownersFor(`mcp.lock ${many}`, "mcp.lock")).toHaveLength(50);
  });
});

describe("the repository's CODEOWNERS", () => {
  it("is the first of GitHub's places, read for the lock's path from the repository's root", async () => {
    const root = await repository({
      "CODEOWNERS": "mcp.lock @acme/root\n",
      ".github/CODEOWNERS": "/services/api/mcp.lock @acme/api\n",
      "services/api/.mcp.json": "{}",
    });
    expect(lockOwners(join(root, "services/api"), "mcp.lock")).toEqual({ file: ".github/CODEOWNERS", path: "services/api/mcp.lock", owners: ["@acme/api"] });
  });

  it("is GitLab's own folder when nothing else is there", async () => {
    const root = await repository({ ".gitlab/CODEOWNERS": "mcp.lock @acme/gitlab\n" });
    expect(lockOwners(root, "mcp.lock")).toEqual({ file: ".gitlab/CODEOWNERS", path: "mcp.lock", owners: ["@acme/gitlab"] });
  });

  it("says nothing without a repository, without the file, or for a lock outside the repository", async () => {
    const bare = await mkdtemp(join(tmpdir(), "stanchit-codeowners-bare-"));
    dirs.push(bare);
    expect(lockOwners(bare, "mcp.lock")).toBeUndefined();
    const root = await repository({ "README.md": "# no owners" });
    expect(lockOwners(root, "mcp.lock")).toBeUndefined();
    const owned = await repository({ CODEOWNERS: "* @acme/everyone\n" });
    expect(lockOwners(owned, "../elsewhere/mcp.lock")).toBeUndefined();
  });
});

describe("push", () => {
  let server: Server;
  let origin = "";
  const received: string[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (settingsNotFound(request, response)) return;
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        received.push(body);
        response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ readingId: "0123456789abcdef", verdict: "clean", exitCode: 0, changes: [], decision: { blocked: false, reasons: [] }, url: `${origin}/r/1` }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const pushFrom = async (root: string) => {
    const savedHome = process.env["HOME"];
    process.env["HOME"] = join(root, "home");
    try {
      await runPush({ projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: 20_000, allowUnreachable: false, format: "json", apiUrl: origin, token: "stch_test", project: "web", provenance: false });
    } finally {
      process.env["HOME"] = savedHome;
    }
    return JSON.parse(received.splice(0).at(-1) ?? "{}") as { codeowners?: unknown };
  };

  it("sends who the repository's CODEOWNERS says owns the lock", async () => {
    const root = await repository({
      ".github/CODEOWNERS": "mcp.lock @acme/platform\n",
      ".mcp.json": JSON.stringify({ mcpServers: { wire: { command: process.execPath, args: [SERVER] } } }),
    });
    expect((await pushFrom(root)).codeowners).toEqual({ file: ".github/CODEOWNERS", path: "mcp.lock", owners: ["@acme/platform"] });
  });

  it("sends nothing about owners from a repository without the file", async () => {
    const root = await repository({ ".mcp.json": JSON.stringify({ mcpServers: { wire: { command: process.execPath, args: [SERVER] } } }) });
    expect(await pushFrom(root)).not.toHaveProperty("codeowners");
  });
});
