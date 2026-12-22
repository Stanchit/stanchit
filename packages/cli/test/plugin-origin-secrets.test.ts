/**
 * Where a plugin comes from, as `mcp.lock` records it for a plugin that could not be pinned.
 *
 * Found in an audit: only an entry's `url` was read as an address. A `registry`, a `package` or a
 * string source given as one kept its userinfo and query, Devin's string entry was kept whole, and
 * a `command` source kept its arguments, in `unaudited[<plugin>].plugin.origin`, which `init
 * --allow-unreachable` and `review` write, and the reason for a `command` source quoted it. Both go
 * into the reading `push` sends.
 */
import { realpath, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN } from "../src/lib/exit";
import { readLockfile } from "../src/lock/io";
import { parseDevinEntry } from "../src/plugins/devin";
import { whereOf } from "../src/plugins/resolve";
import { catalogue, fileUrl, repository, settings } from "./plugin-fixtures";

/*
 * Token-shaped values are built at run time and never written whole: a literal one in this
 * repository is what GitHub's push protection refused once.
 */
const joined = (...parts: string[]) => parts.join("");
const PASSWORD = joined("S3cret", "Passw0rd");
const KEY = joined("Zq8x", "T3vN", "w7Kd", "2Lp9", "Rf4H");
const LOWER = joined("t0k3n", "abcdefghij", "klmnop");
const SECRETS = new RegExp(`${PASSWORD}|${KEY}|${LOWER}`);

describe("whereOf", () => {
  it("takes the credentials out of every address in an entry, not only its url", () => {
    expect(whereOf({ source: "npm", package: "@acme/tool", version: "^1.0.0", registry: `https://ci:${PASSWORD}@npm.acme.example/?token=${KEY}` })).toEqual({
      source: "npm",
      package: "@acme/tool",
      version: "^1.0.0",
      registry: "https://npm.acme.example/",
    });
    expect(whereOf({ source: "npm", package: `https://ci:${PASSWORD}@npm.acme.example/tool-1.0.0.tgz` })).toEqual({ source: "npm", package: "https://npm.acme.example/tool-1.0.0.tgz" });
    expect(whereOf({ source: "url", url: `https://${LOWER}@git.acme.example/acme/plugins.git` })).toEqual({ source: "url", url: "https://git.acme.example/acme/plugins.git" });
  });

  it("takes a credential out of a command source, and keeps the rest of the command", () => {
    expect(whereOf({ source: "command", command: `acme-tool plugin-path --api-key ${KEY}` })).toEqual({ source: "command", command: "acme-tool plugin-path --api-key REDACTED" });
    expect(whereOf({ source: "command", command: "acme-tool plugin-path" })).toEqual({ source: "command", command: "acme-tool plugin-path" });
  });

  it("reads Devin's string entry as an address, and keeps the directory after its #", () => {
    for (const written of [`https://oauth2:${PASSWORD}@gitlab.acme.example/acme/plugins.git`, `https://${LOWER}@git.acme.example/acme/plugins.git#plugins/lint`]) {
      const parsed = parseDevinEntry(written);
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(JSON.stringify(whereOf(parsed.written))).not.toMatch(SECRETS);
    }
    expect(whereOf(`https://${LOWER}@git.acme.example/acme/plugins.git#plugins/lint`)).toEqual({ source: "https://git.acme.example/acme/plugins.git#plugins/lint" });
  });

  it("leaves a source with nothing to take out as it is written", () => {
    for (const source of ["./plugins/lint", "acme/plugins", "git@github.com:acme/plugins.git"]) expect(whereOf(source)).toEqual({ source });
    const github = { source: "github", repo: "acme/plugins", ref: "v1.2.0", sha: "1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c" };
    expect(whereOf(github)).toEqual(github);
    const npm = { source: "npm", package: "@acme/tool", version: "1.0.0", registry: "https://npm.acme.example/" };
    expect(whereOf(npm)).toEqual(npm);
  });
});

describe("a plugin that cannot be pinned, left unaudited", () => {
  const TIMEOUT = 30_000;
  let base: string;
  let root: string;
  let market: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const name of ["STANCHIT_TEST_LOCAL_SOURCES", "HOME", "GITHUB_TOKEN", "GH_TOKEN"]) saved[name] = process.env[name];
    process.env["STANCHIT_TEST_LOCAL_SOURCES"] = "1";
    delete process.env["GITHUB_TOKEN"];
    delete process.env["GH_TOKEN"];
  });

  afterAll(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "stanchit-plugin-origin-")));
    root = join(base, "project");
    market = join(base, "market");
    process.env["HOME"] = join(base, "home");
    await repository(root, { "README.md": "the project\n" });
    // The last two are not fetched: a command source is never run, and an npm range is refused before the registry is asked.
    await repository(market, {
      ".claude-plugin/marketplace.json": catalogue("acme-tools", [
        { name: "formatter", source: "./plugins/formatter" },
        { name: "runner", source: { source: "command", command: `acme-tool plugin-path --api-key ${KEY}` } },
        { name: "tool", source: { source: "npm", package: "@acme/tool", version: "^1.0.0", registry: `https://ci:${PASSWORD}@npm.acme.example/` } },
      ]),
      "plugins/formatter/.claude-plugin/plugin.json": JSON.stringify({ name: "formatter", version: "2.0.0" }),
      "plugins/formatter/skills/format/SKILL.md": "---\nname: format\n---\nFormat the files the user names.\n",
    });
    // One that can be pinned beside them, since init writes no lock that pins nothing.
    const enabledPlugins = { "formatter@acme-tools": true, "runner@acme-tools": true, "tool@acme-tools": true };
    await settings(root, { extraKnownMarketplaces: { "acme-tools": { source: { source: "git", url: fileUrl(market) } } }, enabledPlugins });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it(
    "is recorded, and its reason given, without the credentials its marketplace entry holds",
    async () => {
      const out: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
      const options: CommonOptions = { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT, startServers: true, allowUnreachable: true, format: "human", provenance: false };
      let result: number;
      try {
        result = await runInit(options);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      expect(result).toBe(EXIT_CLEAN);
      const output = out.join("");
      expect(output).toContain("has a command source");
      expect(output).not.toMatch(SECRETS);

      const lock = await readLockfile(join(root, "mcp.lock"));
      expect(lock.unaudited?.["plugin:runner@acme-tools"]?.plugin?.origin).toEqual({ source: "command", command: "acme-tool plugin-path --api-key REDACTED" });
      expect(lock.unaudited?.["plugin:tool@acme-tools"]?.plugin?.origin).toEqual({ source: "npm", package: "@acme/tool", version: "^1.0.0", registry: "https://npm.acme.example/" });
      expect(await readFile(join(root, "mcp.lock"), "utf8")).not.toMatch(SECRETS);
    },
    TIMEOUT * 2,
  );
});
