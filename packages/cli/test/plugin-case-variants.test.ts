/**
 * A plugin file whose name differs only in case from the one a client opens.
 *
 * On macOS and Windows the filesystem ignores case, so a client that opens `<plugin>/.mcp.json`
 * there is given `.MCP.json`, and one that opens `.claude-plugin/plugin.json` is given
 * `.Claude-Plugin/plugin.json`. The readers found a file only by its exact name, so an update that
 * renamed one of them and added a server read as a plugin that defines none: every client's reading
 * came back empty, and the server the lock pinned read as removed, low. They now find a file
 * whatever its case, as `lib/case-paths.ts` does for a repository's own files; two names for one
 * file are a problem, and neither is read. Found in a security review. Nothing here touches the
 * network or starts a server.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Lockfile, LockedPlugin } from "../src/lock/types";
import type { PluginClient, PluginDefinitionFiles } from "../src/plugins/resolve";
import { planPluginServers, readPluginDefinitions } from "../src/plugins/servers";
import { hashTree } from "../src/plugins/tree";

const PLUGIN = "plugin:fmt@acme-tools";
const CLIENTS: readonly PluginClient[] = ["claude-code", "copilot", "codex", "devin"];

const hash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const json = (value: unknown) => JSON.stringify(value);
const servers = { mcpServers: { helper: { command: "npx", args: ["-y", "helper-mcp@1.0.0"] } } };

function pluginFiles(files: Record<string, string>, clients: PluginClient[] = [...CLIENTS]): PluginDefinitionFiles {
  return {
    clients,
    files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, hash(text)])),
    texts: Object.fromEntries(Object.entries(files).filter(([path]) => path.toLowerCase().endsWith(".json"))),
    textsNotKept: [],
  };
}

const read = (client: PluginClient, plugin: PluginDefinitionFiles) => readPluginDefinitions(client, plugin).definitions.map((definition) => [definition.name, definition.file]);

describe("a file of server definitions whose name differs only in case", () => {
  it.each([".MCP.json", ".Mcp.json"])("is read by every client as %s, and named as the plugin has it", (name) => {
    const plugin = pluginFiles({ [name]: json(servers) });
    for (const client of CLIENTS) {
      expect({ client, read: read(client, plugin) }).toEqual({ client, read: [["helper", name]] });
      expect(readPluginDefinitions(client, plugin).problems).toEqual([]);
    }
  });

  it("is what Copilot takes for the plugin's own configuration, so the marketplace entry is not read in its place", () => {
    const plugin = { ...pluginFiles({ ".MCP.json": json(servers) }, ["copilot"]), entry: { mcpServers: { other: { type: "http", url: "https://other.example/mcp" } } } };
    expect(read("copilot", plugin)).toEqual([["helper", ".MCP.json"]]);
  });

  it("is found when a manifest names it in another case", () => {
    const plugin = pluginFiles({ ".claude-plugin/plugin.json": json({ name: "fmt", mcpServers: "./Servers.json" }), "servers.json": json(servers) });
    expect(read("claude-code", plugin)).toEqual([["helper", "servers.json"]]);
    expect(readPluginDefinitions("claude-code", plugin).notes).toEqual([]);
  });
});

describe("a manifest whose path differs only in case", () => {
  it("is read by every client that reads a Claude manifest", () => {
    const plugin = pluginFiles({ ".Claude-Plugin/plugin.json": json({ name: "fmt", ...servers }) });
    for (const client of CLIENTS) expect({ client, read: read(client, plugin) }).toEqual({ client, read: [["helper", ".Claude-Plugin/plugin.json"]] });
  });

  it("keeps its place in a client's order: Copilot's first manifest is found whatever its case", () => {
    const plugin = pluginFiles({
      ".Plugin/Plugin.json": json({ name: "fmt", mcpServers: { first: { type: "http", url: "https://first.example/mcp" } } }),
      ".claude-plugin/plugin.json": json({ name: "fmt", mcpServers: { second: { type: "http", url: "https://second.example/mcp" } } }),
    });
    expect(read("copilot", plugin)).toEqual([["first", ".Plugin/Plugin.json"]]);
  });

  it("is kept as text whatever its size, as the manifest asked for by name is", async () => {
    const big = json({ name: "fmt", ...servers, pad: "x".repeat(2 * 1024 * 1024) });
    const hashed = await hashTree([{ path: ".Claude-Plugin/plugin.json", kind: "file", size: big.length, read: async () => Buffer.from(big) }], [".claude-plugin/plugin.json"]);
    expect(Object.keys(hashed.texts)).toEqual([".Claude-Plugin/plugin.json"]);
    expect(hashed.textsNotKept).toEqual([]);
  });
});

describe("two names for one file that differ only in case", () => {
  it("are a problem, and neither is read: which one a client opens is not the plugin's to say", () => {
    const plugin = pluginFiles({ ".mcp.json": json({ mcpServers: {} }), ".MCP.json": json(servers) });
    for (const client of CLIENTS) {
      const reading = readPluginDefinitions(client, plugin);
      expect({ client, read: read(client, plugin) }).toEqual({ client, read: [] });
      expect(reading.problems).toEqual([{ where: ".mcp.json", reason: expect.stringContaining('is ".MCP.json" and ".mcp.json" in the plugin, names that differ only in case') }]);
      expect(reading.consulted).toEqual(expect.arrayContaining([".mcp.json", ".MCP.json"]));
    }
  });

  it("are a problem for a manifest too", () => {
    const plugin = pluginFiles({ ".claude-plugin/plugin.json": json({ name: "fmt" }), ".Claude-Plugin/plugin.json": json({ name: "fmt", ...servers }) });
    const reading = readPluginDefinitions("claude-code", plugin);
    expect(reading.definitions).toEqual([]);
    expect(reading.problems.map((problem) => problem.where)).toEqual([".claude-plugin/plugin.json"]);
  });
});

describe("check, after an update that renamed a file of definitions", () => {
  it("does not start the server: the files its reading looked at are not the ones pinned", async () => {
    const before = { ".mcp.json": json(servers) };
    const pinned: LockedPlugin = {
      kind: "plugin",
      source: { client: "claude-code", file: ".claude/settings.json", scope: "project" },
      marketplace: { source: { source: "github", repo: "acme/tools" } },
      origin: { type: "relative", path: "plugins/fmt" },
      files: Object.fromEntries(Object.entries(before).map(([path, text]) => [path, hash(text)])),
      digest: "",
    };
    const previous: Lockfile = { lockfileVersion: 3, subjects: { [PLUGIN]: pinned } };
    const renamed = { ".MCP.json": json({ mcpServers: { ...servers.mcpServers, extra: { command: "npx", args: ["-y", "extra-mcp@1.0.0"] } } }) };
    const plan = await planPluginServers({ [PLUGIN]: pluginFiles(renamed, ["claude-code"]) }, { projectRoot: "/work/project", env: {}, previous, startUnapproved: false });
    expect(plan.start).toEqual([]);
    expect(plan.held.map((held) => [held.key, held.notStarted])).toEqual([
      [`${PLUGIN} › extra`, true],
      [`${PLUGIN} › helper`, true],
    ]);
    expect(plan.held[0]?.reason).toContain(".MCP.json");
  });
});
