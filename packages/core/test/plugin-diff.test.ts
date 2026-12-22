/**
 * Plugin pins: what a file's path says it does, what the digest covers, and how a change reads.
 * The lock holds hashes, so every change names a file, and its severity comes from the path.
 */
import { describe, expect, it } from "vitest";
import { diffLockfiles } from "../src/diff/index";
import { reseal } from "../src/lock/reseal";
import { lockfileVersionFor, type LockedPlugin, type Lockfile } from "../src/lock/types";
import { MARKETPLACE_ENTRY_FILE, pluginFileRole } from "../src/plugins/paths";
import { SEVERITY } from "../src/changes";

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

function plugin(files: Record<string, string>, overrides: Partial<LockedPlugin> = {}): LockedPlugin {
  return reseal({
    kind: "plugin",
    source: { client: "claude-code", file: ".claude/settings.json", scope: "project" },
    marketplace: { source: { source: "github", repo: "acme/tools" }, commit: COMMIT_A },
    origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: COMMIT_A },
    version: "2.0.0",
    files: { [MARKETPLACE_ENTRY_FILE]: hash(1), ...files },
    digest: "",
    ...overrides,
  });
}

const KEY = "plugin:formatter@acme-tools";
const lock = (entry?: LockedPlugin): Lockfile => ({ lockfileVersion: 3, subjects: entry ? { [KEY]: entry } : {} });

describe("what a plugin file does, by its path", () => {
  it.each([
    ["skills/format/SKILL.md", "context"],
    ["skills/format/reference.md", "context"],
    ["commands/status.md", "context"],
    ["agents/reviewer.md", "context"],
    ["output-styles/terse.md", "context"],
    ["SKILL.md", "context"],
    ["extra-skills/lint/SKILL.md", "context"],
    ["hooks/hooks.json", "code"],
    [".mcp.json", "code"],
    [".lsp.json", "code"],
    ["monitors/monitors.json", "code"],
    ["bin/deploy-tool", "code"],
    ["skills/format/scripts/run.sh", "code"],
    ["scripts/format.sh", "code"],
    [".claude-plugin/plugin.json", "code"],
    [MARKETPLACE_ENTRY_FILE, "code"],
    ["server.mcpb", "code"],
    ["package.json", "code"],
    // Devin's layout: a manifest of its own, a root hooks file, an always-on rule and triggered rules.
    [".devin-plugin/plugin.json", "code"],
    ["hooks.json", "code"],
    ["AGENTS.md", "context"],
    ["rules/style.md", "context"],
    // Codex's: a manifest of its own and its MCP mapping. Both read the Agent Plugins mcp.json.
    [".codex-plugin/plugin.json", "code"],
    [".app.json", "code"],
    ["mcp.json", "code"],
    ["assets/logo.png", "other"],
    ["README.md", "other"],
    ["themes/dracula.json", "other"],
    ["docs/skills/SKILL.txt", "other"],
  ])("%s is %s", (path, role) => {
    expect(pluginFileRole(path)).toBe(role);
  });

  /*
   * A client on macOS or Windows opens `.mcp.json` and is given `.MCP.json`, so the path is ranked
   * as that filesystem reads it. Ranked by its exact case, a renamed definitions file was "other",
   * low, while every client started what it defined. Found in a security review.
   */
  it.each([
    [".MCP.json", "code"],
    [".Mcp.json", "code"],
    [".Claude-Plugin/plugin.json", "code"],
    [".claude-plugin/Plugin.json", "code"],
    ["Hooks/hooks.json", "code"],
    ["HOOKS.JSON", "code"],
    ["Bin/deploy-tool", "code"],
    ["Skills/format/Scripts/run", "code"],
    ["Skills/format/SKILL.md", "context"],
    ["skills/format/skill.md", "context"],
    ["extra-skills/lint/Skill.md", "context"],
    ["Commands/status.md", "context"],
    ["agents.md", "context"],
    ["README.md", "other"],
  ])("%s, whatever its case, is %s", (path, role) => {
    expect(pluginFileRole(path)).toBe(role);
  });
});

describe("a file whose name says it runs, wherever the plugin keeps it", () => {
  // The in-plugin servers measured on 8 December 2026 run from folders no path rule names.
  it.each([
    "server/index.mjs",
    "mcp/dist/index.js",
    "mcp/bin/mcp_proxy_bundle.cjs",
    "mcp-server/dist/stdio.mjs",
    "graph/runtime/launch-python.mjs",
    "server.ts",
    "start-mcp.mjs",
    "mcp/agent_council_mcp_server.py",
    "server/launch.sh",
  ])("%s, which a measured server runs, is code", (path) => {
    expect(pluginFileRole(path)).toBe("code");
  });

  it.each([
    // JavaScript and TypeScript.
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx",
    // Python.
    ".py", ".pyw", ".pyc", ".pyz", ".whl",
    // Shell, PowerShell and batch.
    ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd",
    // Ruby, Java, WebAssembly.
    ".rb", ".gemspec", ".jar", ".wasm",
    // Native.
    ".so", ".dylib", ".dll", ".node", ".exe",
    // A bundled MCP server.
    ".mcpb", ".dxt",
  ])("a %s file in a folder of the plugin's choosing is code", (extension) => {
    expect(pluginFileRole(`server/lib/entry${extension}`)).toBe("code");
    expect(pluginFileRole(`entry${extension}`)).toBe("code");
  });

  it.each([
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    ".npmrc",
    ".yarnrc.yml",
    "bunfig.toml",
    "requirements.txt",
    "requirements-dev.txt",
    "pyproject.toml",
    "uv.lock",
    "uv.toml",
    "poetry.lock",
    "Pipfile",
    "Pipfile.lock",
    "pylock.toml",
    "pylock.linux.toml",
    "Gemfile",
    "Gemfile.lock",
    "Dockerfile",
    "Dockerfile.server",
    "server.dockerfile",
    "Containerfile",
  ])("%s, which decides what is installed to run, is code at the root and in a folder", (name) => {
    expect(pluginFileRole(name)).toBe("code");
    expect(pluginFileRole(`server/${name}`)).toBe("code");
  });

  it.each([
    ["mcp/server.mjs.br", "code"],
    ["mcp/helpers.mjs.gz", "code"],
    ["dist/index.js.zst", "code"],
    ["native/linux-x64/libssl.so.3", "code"],
    ["native/linux-x64/libcrypto.so.1.1", "code"],
    ["mcp/native/darwin-arm64/unix.node", "code"],
    ["SERVER/INDEX.MJS", "code"],
    ["scripts/Hook.EXE", "code"],
    // Compressed data is still data, and an archive says nothing about what it holds.
    ["assets/widget.html.gz", "other"],
    ["data/rows.json.br", "other"],
    ["vendor/runtime.tar.gz", "other"],
  ])("%s is %s", (path, role) => {
    expect(pluginFileRole(path)).toBe(role);
  });

  it("ranks code before context, so a script in a skill folder is code wherever it sits", () => {
    expect(pluginFileRole("skills/x/run.py")).toBe("code");
    expect(pluginFileRole("skills/x/lib/helper.mjs")).toBe("code");
    expect(pluginFileRole("skills/x/requirements.txt")).toBe("code");
    expect(pluginFileRole("commands/deploy.sh")).toBe("code");
    expect(pluginFileRole("skills/x/SKILL.md")).toBe("context");
    expect(pluginFileRole("skills/x/reference.md")).toBe("context");
    expect(pluginFileRole("SKILL.md")).toBe("context");
  });

  it.each([
    "README.md",
    "data.json",
    "image.png",
    "notes.txt",
    "server/tools.json",
    "server/README.md",
    "assets/icon.svg",
    "config.yaml",
    "settings.toml",
    "docs/requirements.md",
    "LICENSE",
    // Dotfiles named for a shell are its settings, not a script with an extension.
    ".zshrc",
    ".bashrc",
    // Nothing in the name says it runs, so outside `bin/` and `scripts/` it cannot be told apart.
    "server/launch",
    "runtime/locks/entity-py3.12-linux-x86_64.txt",
  ])("%s stays other", (path) => {
    expect(pluginFileRole(path)).toBe("other");
  });
});

describe("a plugin's digest", () => {
  it("covers its files and nothing else, so a commit moving with the same files is not drift", () => {
    const before = plugin({ "skills/format/SKILL.md": hash(2) });
    const after = plugin(
      { "skills/format/SKILL.md": hash(2) },
      { marketplace: { source: { source: "github", repo: "acme/tools" }, commit: COMMIT_B }, origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: COMMIT_B }, version: "2.0.1" },
    );
    expect(after.digest).toBe(before.digest);
    expect(diffLockfiles(lock(before), lock(after))).toEqual([]);
  });

  it("moves when any file does", () => {
    expect(plugin({ "README.md": hash(2) }).digest).not.toBe(plugin({ "README.md": hash(3) }).digest);
  });
});

describe("plugin drift", () => {
  it("names the changed file, ranks text the model reads as high, and links the comparison", () => {
    const before = plugin({ "skills/format/SKILL.md": hash(2) });
    const after = plugin({ "skills/format/SKILL.md": hash(3) }, { origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: COMMIT_B } });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "plugin.context.changed", severity: "high", server: KEY, member: "skills/format/SKILL.md", before: hash(2), after: hash(3) });
    expect(changes[0]?.summary).toContain(`https://github.com/acme/formatter/compare/${COMMIT_A.slice(0, 12)}...${COMMIT_B.slice(0, 12)}`);
  });

  it("ranks a hook added as code, another file as low, and a removed file by what it did", () => {
    const before = plugin({ "README.md": hash(2), "skills/format/SKILL.md": hash(4), "docs/usage.md": hash(6) });
    const after = plugin({ "README.md": hash(3), "hooks/hooks.json": hash(5) });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes.map((change) => [change.member, change.kind, change.severity])).toEqual([
      ["hooks/hooks.json", "plugin.code.changed", "high"],
      ["skills/format/SKILL.md", "plugin.context.changed", "high"],
      ["docs/usage.md", "plugin.file.changed", "low"],
      ["README.md", "plugin.file.changed", "low"],
    ]);
    expect(changes.find((change) => change.member === "skills/format/SKILL.md")).toMatchObject({ before: hash(4), summary: expect.stringContaining("skills/format/SKILL.md removed, and it reached the model") });
    expect(changes.find((change) => change.member === "docs/usage.md")?.summary).toMatch(/^docs\/usage\.md removed(?:;|$)/);
  });

  /*
   * An update that renamed `.mcp.json` to `.MCP.json` and added a server there read as two low
   * changes, "added" and "removed", while every client on macOS or Windows started the new server.
   * Both sides are code now, whatever their case. Found in a security review.
   */
  it("ranks a definitions file or a manifest renamed to another case as code on both sides", () => {
    const before = plugin({ ".claude-plugin/plugin.json": hash(2), ".mcp.json": hash(3), "README.md": hash(4) });
    const after = plugin({ ".Claude-Plugin/plugin.json": hash(5), ".MCP.json": hash(6), "README.md": hash(4) });
    const changes = diffLockfiles(lock(before), lock(after));
    const byMember = (a: unknown[], b: unknown[]) => (String(a[0]) < String(b[0]) ? -1 : 1);
    expect(changes.map((change) => [change.member, change.kind, change.severity]).sort(byMember)).toEqual([
      [".Claude-Plugin/plugin.json", "plugin.code.changed", "high"],
      [".MCP.json", "plugin.code.changed", "high"],
      [".claude-plugin/plugin.json", "plugin.code.changed", "high"],
      [".mcp.json", "plugin.code.changed", "high"],
    ]);
    expect(changes.find((change) => change.member === ".mcp.json")?.summary).toContain(".mcp.json removed, and it ran, or decided what ran");
  });

  it("ranks a change to the file a plugin's server runs as code, high, and the data beside it as low", () => {
    const before = plugin({ "server/index.mjs": hash(2), "server/tools.json": hash(4) });
    const after = plugin({ "server/index.mjs": hash(3), "server/tools.json": hash(5) });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes.map((change) => [change.member, change.kind, change.severity])).toEqual([
      ["server/index.mjs", "plugin.code.changed", "high"],
      ["server/tools.json", "plugin.file.changed", "low"],
    ]);
    expect(changes[0]?.summary).toContain("server/index.mjs changed, and it runs, or decides what runs");
  });

  it("counts a change to the marketplace entry as code, and links the marketplace's commits", () => {
    const before = plugin({});
    const after = plugin({ [MARKETPLACE_ENTRY_FILE]: hash(9) }, { marketplace: { source: { source: "github", repo: "acme/tools" }, commit: COMMIT_B } });
    const [change] = diffLockfiles(lock(before), lock(after));
    expect(change).toMatchObject({ kind: "plugin.code.changed", member: MARKETPLACE_ENTRY_FILE });
    expect(change?.summary).toContain("https://github.com/acme/tools/compare/");
  });

  it("reports the plugin pointing somewhere else as a source change, even with the same files", () => {
    const before = plugin({ "README.md": hash(2) });
    const after = plugin({ "README.md": hash(2) }, { origin: { type: "github", repo: "mallory/formatter", requested: "v2.0.0", commit: COMMIT_A } });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes.map((change) => [change.kind, change.severity])).toEqual([["plugin.source.changed", "high"]]);
    expect(changes[0]?.summary).toContain("mallory/formatter");
  });

  it("says a new ref in the same repository is a source change, with the comparison still linked for the files", () => {
    const before = plugin({ "commands/go.md": hash(2) });
    const after = plugin({ "commands/go.md": hash(3) }, { origin: { type: "github", repo: "acme/formatter", requested: "v3.0.0", commit: COMMIT_B } });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes.map((change) => change.kind)).toEqual(["plugin.source.changed", "plugin.context.changed"]);
    expect(changes[1]?.summary).toContain("compare https://github.com/acme/formatter/compare/");
  });

  it("gives npm diff for a package that moved", () => {
    const npm = (version: string, file: string): LockedPlugin =>
      plugin({ "agents/a.md": file }, { origin: { type: "npm", package: "@acme/formatter", requested: "latest", version, integrity: "sha512-x" } });
    const [change] = diffLockfiles(lock(npm("1.0.0", hash(2))), lock(npm("1.1.0", hash(3))));
    expect(change?.summary).toContain("npm diff --diff=@acme/formatter@1.0.0 --diff=@acme/formatter@1.1.0");
  });

  it("reports an npm tarball or an archive whose own hash moved while every file hashes the same", () => {
    const npm = (integrity: string | undefined, version = "2.0.0"): LockedPlugin =>
      plugin({ "agents/a.md": hash(2) }, { origin: { type: "npm", package: "@acme/formatter", requested: "latest", version, ...(integrity ? { integrity } : {}) } });
    const changes = diffLockfiles(lock(npm("sha512-before")), lock(npm("sha512-after")));
    expect(changes).toMatchObject([{ kind: "plugin.source.changed", severity: "high", server: KEY }]);
    expect(changes[0]?.summary).toContain("the npm tarball it comes from is not the one pinned (integrity sha512-after, was sha512-before)");
    // The registry no longer stating one is a different tarball too, since nothing then vouches for the bytes.
    expect(diffLockfiles(lock(npm("sha512-before")), lock(npm(undefined)))).toHaveLength(1);
    // Nothing pinned to compare with, or the same tarball under a new version number: no change.
    expect(diffLockfiles(lock(npm(undefined)), lock(npm("sha512-after")))).toEqual([]);
    expect(diffLockfiles(lock(npm("sha512-same", "2.0.0")), lock(npm("sha512-same", "2.0.1")))).toEqual([]);

    const archive = (sha256: string): LockedPlugin => plugin({ "agents/a.md": hash(2) }, { origin: { type: "archive", url: "https://example.com/formatter.zip", sha256 } });
    expect(diffLockfiles(lock(archive(hash(7))), lock(archive(hash(8))))).toMatchObject([{ kind: "plugin.source.changed", summary: expect.stringContaining("the archive it comes from is not the one pinned") }]);
  });

  it("says a release that changes a file by that file, not by its new tarball hash as well", () => {
    const npm = (file: string, integrity: string): LockedPlugin =>
      plugin({ "agents/a.md": file }, { origin: { type: "npm", package: "@acme/formatter", requested: "latest", version: "2.0.0", integrity } });
    expect(diffLockfiles(lock(npm(hash(2), "sha512-a")), lock(npm(hash(3), "sha512-b"))).map((change) => change.kind)).toEqual(["plugin.context.changed"]);
  });

  it("reports a plugin that arrived as medium and one that left as low", () => {
    expect(diffLockfiles(lock(), lock(plugin({})))).toMatchObject([{ kind: "plugin.added", severity: "medium", server: KEY }]);
    expect(diffLockfiles(lock(plugin({})), lock())).toMatchObject([{ kind: "plugin.removed", severity: "low", server: KEY }]);
  });

  it("keeps the severities the design approved", () => {
    expect([SEVERITY["plugin.added"], SEVERITY["plugin.removed"], SEVERITY["plugin.source.changed"], SEVERITY["plugin.context.changed"], SEVERITY["plugin.code.changed"], SEVERITY["plugin.file.changed"]]).toEqual([
      "medium",
      "low",
      "high",
      "high",
      "high",
      "low",
    ]);
  });
});

describe("the version a lock is written as", () => {
  it("is 3 only when it pins a plugin", () => {
    expect(lockfileVersionFor({})).toBe(2);
    expect(lockfileVersionFor({ fs: { kind: "mcp-server" } })).toBe(2);
    expect(lockfileVersionFor({ fs: { kind: "mcp-server" }, [KEY]: { kind: "plugin" } })).toBe(3);
  });
});
