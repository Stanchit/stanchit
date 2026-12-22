/**
 * Devin's plugins: `requiredPlugins` and `optionalPlugins` in `.devin/config.json`, and the plugins
 * those require in turn, read without the network. GitHub sources (`owner/repo`, `{ "source":
 * "github" }`, a github.com URL) are fetched from local repositories through git's `insteadOf`, so
 * every entry form goes through the same fetch a real one would.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { runReview } from "../src/commands/review";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import { readLockfile } from "../src/lock/io";
import type { LockedPlugin } from "../src/lock/types";
import { capturePlugins } from "../src/plugins/capture";
import { MAX_REQUIRED_DEPTH, parseDevinEntry } from "../src/plugins/devin";
import { commit, fileUrl, git, repository } from "./plugin-fixtures";

const TIMEOUT = 30_000;
let base: string;
let root: string;
let github: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const name of ["STANCHIT_TEST_LOCAL_SOURCES", "HOME", "GITHUB_TOKEN", "GH_TOKEN", "GIT_CONFIG_GLOBAL"]) saved[name] = process.env[name];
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
  base = await realpath(await mkdtemp(join(tmpdir(), "stanchit-devin-")));
  root = join(base, "project");
  github = join(base, "github");
  process.env["HOME"] = join(base, "home");
  // https://github.com/<owner>/<repo>.git is read from <base>/github/<owner>/<repo>.git.
  await writeFile(join(base, "gitconfig"), `[url "file://${github}/"]\n\tinsteadOf = https://github.com/\n`, "utf8");
  process.env["GIT_CONFIG_GLOBAL"] = join(base, "gitconfig");
  await repository(root, { "README.md": "the project\n" });
});

afterEach(() => rm(base, { recursive: true, force: true }));

/** A repository standing in for github.com/<owner>/<repo>; returns its first commit. */
function onGithub(repo: string, files: Parameters<typeof repository>[1]): Promise<string> {
  return repository(join(github, `${repo}.git`), files);
}

function plugin(name: string, required: unknown[] = [], extra: Record<string, unknown> = {}): Record<string, string> {
  return {
    ".devin-plugin/plugin.json": JSON.stringify({ name, version: "1.0.0", ...(required.length > 0 ? { requiredPlugins: required } : {}), ...extra }),
    [`skills/${name}/SKILL.md`]: `---\nname: ${name}\n---\nUse ${name}.\n`,
  };
}

async function devinConfig(value: unknown): Promise<void> {
  await mkdir(join(root, ".devin"), { recursive: true });
  await writeFile(join(root, ".devin/config.json"), JSON.stringify(value, null, 2), "utf8");
}

const capture = () => capturePlugins({ projectRoot: root, localSources: true, timeoutMs: 20_000, env: {} });

function options(format: CommonOptions["format"] = "human"): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT, startServers: true, allowUnreachable: false, format, provenance: false };
}

async function captured<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string; output: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
  try {
    const result = await run();
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    return { result, stdout: plain(out.join("")), output: plain(out.join("") + err.join("")) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

async function pinned(key: string): Promise<LockedPlugin> {
  const subject = (await readLockfile(join(root, "mcp.lock"))).subjects[key];
  if (subject?.kind !== "plugin") throw new Error(`${key} is not pinned`);
  return subject;
}

describe("each entry form Devin documents", () => {
  it("is read as the source Devin's docs give it, keyed without its sha or ref", () => {
    expect(parseDevinEntry("acme/review-tools")).toMatchObject({ ok: true, key: "plugin:review-tools@devin:acme/review-tools", requested: "", fetchable: { source: "github", repo: "acme/review-tools" } });
    // Every spelling of one GitHub repository is one plugin.
    for (const spelling of ["https://github.com/Acme/Review-Tools.git", "https://github.com/acme/review-tools", "git@github.com:acme/review-tools.git", "ssh://git@github.com/acme/review-tools.git"]) {
      expect(parseDevinEntry(spelling)).toMatchObject({ ok: true, key: "plugin:review-tools@devin:acme/review-tools" });
    }
    expect(parseDevinEntry({ source: "github", repo: "acme/review-tools", sha: "a".repeat(40) })).toMatchObject({ key: "plugin:review-tools@devin:acme/review-tools", requested: `sha ${"a".repeat(40)}` });
    expect(parseDevinEntry({ source: "github", repo: "acme/review-tools", ref: "v2" })).toMatchObject({ key: "plugin:review-tools@devin:acme/review-tools", requested: "ref v2" });
    expect(parseDevinEntry({ source: "url", url: "https://gitlab.com/acme/extra.git" })).toMatchObject({ key: "plugin:extra@devin:gitlab.com/acme/extra" });
    expect(parseDevinEntry({ source: "git-subdir", url: "https://gitlab.com/acme/plugins.git", path: "./plugins/review" })).toMatchObject({ key: "plugin:review@devin:gitlab.com/acme/plugins#plugins/review" });
    // `owner/repo.git` is the same repository, fetched from github.com/owner/repo.git, not .git.git.
    expect(parseDevinEntry("acme/review-tools.git")).toMatchObject({ key: "plugin:review-tools@devin:acme/review-tools", fetchable: { source: "github", repo: "acme/review-tools" } });
    expect(parseDevinEntry("acme/plugins.git#plugins/review")).toMatchObject({ key: "plugin:review@devin:acme/plugins#plugins/review", fetchable: { url: "acme/plugins" } });
    expect(parseDevinEntry("acme/plugins#plugins/review")).toMatchObject({ key: "plugin:review@devin:acme/plugins#plugins/review", fetchable: { source: "git-subdir", url: "acme/plugins", path: "plugins/review" } });
    expect(parseDevinEntry({ source: "github", repo: "acme/x", sha: "a".repeat(40), ref: "main" })).toMatchObject({ unpinnable: expect.stringContaining("sets both sha and ref") });
    expect(parseDevinEntry({ source: "account-upload", bundleId: "bugzilla" })).toMatchObject({ key: "plugin:bugzilla@devin:account-upload", unpinnable: expect.stringContaining("uploaded to Devin") });
    expect(parseDevinEntry("./plugins/local")).toMatchObject({ ok: false });
    // An entry from somebody else's manifest cannot crash the run or put a control character in a key.
    expect(parseDevinEntry("https://gitlab.com/acme/%E0%A4%A")).toMatchObject({ ok: true, key: "plugin:%E0%A4%A@devin:gitlab.com/acme/%E0%A4%A" });
    expect(parseDevinEntry({ source: "git-subdir", url: "acme/plugins", path: "plugins/\u001b[31mred" })).toMatchObject({ ok: false, reason: expect.stringContaining("outside printable ASCII") });
    expect(parseDevinEntry({ source: "npm", package: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining('"npm", which Devin does not document') });
  });

  it(
    "fetches a shorthand, a git URL string, a github object with a sha and one with a ref, and git-subdir in both spellings",
    async () => {
      const shorthand = await onGithub("acme/review-tools", plugin("review-tools"));
      const pinnedSha = await onGithub("acme/audit-logging", plugin("audit-logging"));
      await commit(join(github, "acme/audit-logging.git"), { "skills/audit-logging/SKILL.md": "moved on\n" });
      await onGithub("acme/deploy-tools", plugin("deploy-tools"));
      git(join(github, "acme/deploy-tools.git"), "branch", "v2");
      await onGithub("acme/plugins", { ...Object.fromEntries(Object.entries(plugin("review")).map(([path, text]) => [`plugins/review/${path}`, text])), "README.md": "many plugins\n" });
      const elsewhere = join(base, "gitlab", "extra");
      await repository(elsewhere, plugin("extra"));
      const mono = join(base, "gitlab", "mono");
      await repository(mono, { "tools/lint/commands/lint.md": "Lint.\n", "tools/other/commands/x.md": "x\n" });

      await devinConfig({
        requiredPlugins: [
          "acme/review-tools",
          fileUrl(elsewhere),
          { source: "github", repo: "acme/audit-logging", sha: pinnedSha },
          { source: "github", repo: "acme/deploy-tools", ref: "v2" },
          { source: "git-subdir", url: fileUrl(mono), path: "tools/lint" },
          "acme/plugins#plugins/review",
        ],
        forbiddenPlugins: ["*"],
      });
      const result = await capture();
      expect(result.failures).toEqual([]);
      expect(Object.keys(result.subjects).sort()).toEqual([
        "plugin:audit-logging@devin:acme/audit-logging",
        "plugin:deploy-tools@devin:acme/deploy-tools",
        `plugin:extra@devin:${elsewhere}`,
        `plugin:lint@devin:${mono}#tools/lint`,
        "plugin:review-tools@devin:acme/review-tools",
        "plugin:review@devin:acme/plugins#plugins/review",
      ]);
      const review = result.subjects["plugin:review-tools@devin:acme/review-tools"]!;
      expect(review).toMatchObject({
        source: { client: "devin", file: ".devin/config.json", scope: "project" },
        marketplace: { source: { source: "settings" } },
        origin: { type: "github", repo: "acme/review-tools", commit: shorthand },
        version: "1.0.0",
      });
      // No marketplace, so no marketplace entry: the entry is in the repository's own file.
      expect(Object.keys(review.files)).toEqual([".devin-plugin/plugin.json", "skills/review-tools/SKILL.md"]);
      expect(result.subjects["plugin:audit-logging@devin:acme/audit-logging"]!.origin).toEqual({ type: "github", repo: "acme/audit-logging", requested: pinnedSha, commit: pinnedSha });
      expect(result.subjects["plugin:deploy-tools@devin:acme/deploy-tools"]!.origin).toMatchObject({ type: "github", requested: "v2" });
      expect(result.subjects[`plugin:extra@devin:${elsewhere}`]!.origin).toMatchObject({ type: "url", url: fileUrl(elsewhere) });
      expect(result.subjects[`plugin:lint@devin:${mono}#tools/lint`]).toMatchObject({ origin: { type: "git-subdir", path: "tools/lint" }, files: { "commands/lint.md": expect.any(String) } });
      expect(result.subjects["plugin:review@devin:acme/plugins#plugins/review"]!.origin).toMatchObject({ type: "git-subdir", url: "acme/plugins", path: "plugins/review" });
    },
    TIMEOUT * 2,
  );

  it(
    "pins optionalPlugins too, and what they require",
    async () => {
      await onGithub("acme/extra", plugin("extra", ["acme/base"]));
      await onGithub("acme/base", plugin("base"));
      await devinConfig({ optionalPlugins: ["acme/extra"] });
      const result = await capture();
      expect(result.failures).toEqual([]);
      expect(Object.keys(result.subjects).sort()).toEqual(["plugin:base@devin:acme/base", "plugin:extra@devin:acme/extra"]);
    },
    TIMEOUT,
  );

  it(
    "leaves an uploaded plugin, a sha with a ref, and an entry it cannot read as an unfinished audit",
    async () => {
      await devinConfig({ requiredPlugins: [{ source: "account-upload", bundleId: "bugzilla" }, { source: "github", repo: "acme/x", sha: "a".repeat(40), ref: "main" }, 42] });
      const result = await capture();
      expect(result.failures.map((failure) => [failure.key, failure.whence?.marketplace])).toEqual([
        ["plugin:bugzilla@devin:account-upload", { source: "settings" }],
        ["plugin:x@devin:acme/x", { source: "settings" }],
      ]);
      expect(result.discovery.problems).toEqual([{ file: ".devin/config.json", reason: "requiredPlugins[2] is neither a string nor an object, so it names no plugin source" }]);
    },
    TIMEOUT,
  );
});

describe("plugins a plugin requires", () => {
  it(
    "are pinned each as a subject of its own, named by where they were required",
    async () => {
      await onGithub("acme/top", plugin("top", ["acme/middle"]));
      // Devin falls back to a Claude-format manifest; its requiredPlugins are read from it.
      await onGithub("acme/middle", { ".claude-plugin/plugin.json": JSON.stringify({ name: "middle", requiredPlugins: [{ source: "github", repo: "acme/bottom" }], optionalPlugins: ["acme/never"] }) });
      await onGithub("acme/bottom", plugin("bottom"));
      await devinConfig({ requiredPlugins: ["acme/top"] });
      const result = await capture();
      expect(result.failures).toEqual([]);
      // A plugin's own optionalPlugins are not installed with it, so acme/never is not read.
      expect(Object.keys(result.subjects).sort()).toEqual(["plugin:bottom@devin:acme/bottom", "plugin:middle@devin:acme/middle", "plugin:top@devin:acme/top"]);
      expect(result.subjects["plugin:middle@devin:acme/middle"]!.source).toEqual({ client: "devin", file: "plugin:top@devin:acme/top › .devin-plugin/plugin.json", scope: "project" });
      expect(result.subjects["plugin:bottom@devin:acme/bottom"]!.source.file).toBe("plugin:middle@devin:acme/middle › .claude-plugin/plugin.json");
    },
    TIMEOUT,
  );

  it(
    "are read from a manifest whose path differs only in case, which Devin opens on macOS and Windows",
    async () => {
      await onGithub("acme/top", { ".Devin-Plugin/plugin.json": JSON.stringify({ name: "top", requiredPlugins: ["acme/bottom"] }) });
      await onGithub("acme/bottom", plugin("bottom"));
      await devinConfig({ requiredPlugins: ["acme/top"] });
      const result = await capture();
      expect(result.failures).toEqual([]);
      expect(Object.keys(result.subjects).sort()).toEqual(["plugin:bottom@devin:acme/bottom", "plugin:top@devin:acme/top"]);
      expect(result.subjects["plugin:bottom@devin:acme/bottom"]!.source.file).toBe("plugin:top@devin:acme/top › .Devin-Plugin/plugin.json");
    },
    TIMEOUT,
  );

  it(
    "end a cycle: two plugins that require each other are each pinned once, with every place that names them",
    async () => {
      await onGithub("acme/a", plugin("a", ["acme/b"]));
      await onGithub("acme/b", plugin("b", ["https://github.com/acme/a.git", "acme/b"]));
      await devinConfig({ requiredPlugins: ["acme/a"] });
      const result = await capture();
      expect(result.failures).toEqual([]);
      expect(Object.keys(result.subjects).sort()).toEqual(["plugin:a@devin:acme/a", "plugin:b@devin:acme/b"]);
      expect(result.subjects["plugin:a@devin:acme/a"]!.source).toEqual({ client: "devin", file: ".devin/config.json", scope: "project", alsoIn: ["plugin:b@devin:acme/b › .devin-plugin/plugin.json"] });
    },
    TIMEOUT,
  );

  it(
    `stop at ${MAX_REQUIRED_DEPTH} levels, reporting the next one as not pinned`,
    async () => {
      const depth = MAX_REQUIRED_DEPTH + 1;
      for (let level = 1; level <= depth; level += 1) await onGithub(`acme/p${level}`, plugin(`p${level}`, level < depth ? [`acme/p${level + 1}`] : []));
      await devinConfig({ requiredPlugins: ["acme/p1"] });
      const result = await capture();
      expect(Object.keys(result.subjects)).toHaveLength(MAX_REQUIRED_DEPTH);
      expect(result.failures).toEqual([
        expect.objectContaining({ key: `plugin:p${depth}@devin:acme/p${depth}`, reason: `is required ${depth} levels below .devin/config.json, deeper than the ${MAX_REQUIRED_DEPTH} levels this tool follows, so it was not fetched` }),
      ]);
    },
    TIMEOUT * 2,
  );

  it(
    "are not pinned while two places ask for one plugin at different commits",
    async () => {
      const first = await onGithub("acme/base", plugin("base"));
      await onGithub("acme/top", plugin("top", [{ source: "github", repo: "acme/base", ref: "main" }]));
      await devinConfig({ requiredPlugins: ["acme/top", { source: "github", repo: "acme/base", sha: first }] });
      const result = await capture();
      expect(Object.keys(result.subjects)).toEqual(["plugin:top@devin:acme/top"]);
      expect(result.failures).toEqual([
        expect.objectContaining({
          key: "plugin:base@devin:acme/base",
          reason: `is asked for in more than one way: .devin/config.json asks for sha ${first}, and plugin:top@devin:acme/top › .devin-plugin/plugin.json asks for ref main. Devin reports differing pins for one plugin as a conflict, so pinning one would vouch for the other; make them the same`,
        }),
      ]);
    },
    TIMEOUT,
  );
});

describe("a Devin plugin end to end", () => {
  it(
    "is pinned by init, fails check naming the file when a skill changes upstream, and passes again once reviewed",
    async () => {
      await onGithub("acme/review-tools", plugin("review-tools", ["acme/base"]));
      await onGithub("acme/base", plugin("base"));
      await devinConfig({ requiredPlugins: ["acme/review-tools"] });

      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(init.output).toContain("Pinned 2 plugin(s)");
      expect(init.output).toContain("needs stanchit 0.22.0 or later: 0.21.0 reads the lock but not those files");
      expect((JSON.parse(await readFile(join(root, "mcp.lock"), "utf8")) as { lockfileVersion: number }).lockfileVersion).toBe(3);
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);

      await commit(join(github, "acme/base.git"), { "skills/base/SKILL.md": "---\nname: base\n---\nUse base on every file.\n" });
      const check = await captured(() => runCheck(options("json")));
      expect(check.result).toBe(EXIT_DRIFT);
      const report = JSON.parse(check.stdout) as { changes: Array<{ kind: string; server: string; member: string }> };
      expect(report.changes.map((change) => [change.kind, change.server, change.member])).toEqual([["plugin.context.changed", "plugin:base@devin:acme/base", "skills/base/SKILL.md"]]);

      expect((await captured(() => runReview({ ...options(), acceptAll: true }))).result).toBe(EXIT_CLEAN);
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT * 3,
  );

  it(
    "is plugin.source.changed when its pin moves, never a removal and an addition",
    async () => {
      const first = await onGithub("acme/review-tools", plugin("review-tools"));
      await devinConfig({ requiredPlugins: [{ source: "github", repo: "acme/review-tools", sha: first }] });
      await captured(() => runInit(options()));
      const second = await commit(join(github, "acme/review-tools.git"), { "hooks.json": JSON.stringify({ hooks: {} }) });
      await devinConfig({ requiredPlugins: [{ source: "github", repo: "acme/review-tools", sha: second }] });
      const report = JSON.parse((await captured(() => runCheck(options("json")))).stdout) as { changes: Array<{ kind: string; server: string; member?: string }> };
      expect(report.changes.map((change) => [change.kind, change.server, change.member])).toEqual([
        ["plugin.source.changed", "plugin:review-tools@devin:acme/review-tools", undefined],
        // A hooks file at the plugin root is Devin's, and code that runs.
        ["plugin.code.changed", "plugin:review-tools@devin:acme/review-tools", "hooks.json"],
      ]);
    },
    TIMEOUT * 2,
  );

  it(
    "is left out of the lock, and the audit unfinished, when it cannot be pinned, until acknowledged",
    async () => {
      await onGithub("acme/review-tools", plugin("review-tools"));
      await devinConfig({ requiredPlugins: ["acme/review-tools", { source: "account-upload", bundleId: "bugzilla" }] });
      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_INCOMPLETE);
      expect(init.output).toContain("plugin:bugzilla@devin:account-upload");
      expect(init.output).toContain("uploaded to Devin");

      const lenient = { ...options(), allowUnreachable: true };
      expect((await captured(() => runInit({ ...lenient, force: true }))).result).toBe(EXIT_CLEAN);
      const lock = await readLockfile(join(root, "mcp.lock"));
      expect(lock.unaudited?.["plugin:bugzilla@devin:account-upload"]).toEqual({ plugin: { marketplace: { source: "settings" }, origin: { source: "account-upload" } } });
      expect((await captured(() => runCheck(lenient))).result).toBe(EXIT_CLEAN);
      // Without the flag too: agreed to by where it comes from, which is enough on its own.
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT * 3,
  );

  it(
    "pins nothing for a project with no .devin/config.json, and says where it looked",
    async () => {
      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(init.output).toContain("absent  .devin/config.json (plugins)");
      expect(init.output).toContain("absent  .codex/config.toml (plugins)");
    },
    TIMEOUT,
  );
});

describe("the pinned lock", () => {
  it(
    "is read back by this build's parser, which is 0.21.0's lock schema, unchanged",
    async () => {
      await onGithub("acme/top", plugin("top", ["acme/base"]));
      await onGithub("acme/base", plugin("base"));
      await devinConfig({ requiredPlugins: ["acme/top"], optionalPlugins: ["acme/base"] });
      await captured(() => runInit(options()));
      expect((await pinned("plugin:base@devin:acme/base")).source).toEqual({ client: "devin", file: ".devin/config.json", scope: "project", alsoIn: ["plugin:top@devin:acme/top › .devin-plugin/plugin.json"] });
    },
    TIMEOUT,
  );
});
