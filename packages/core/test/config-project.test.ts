/**
 * A repository's committed MCP configs, read from their text: which paths are config files, how
 * each client's file parses, and what each server is reached by, as the lock writes it. This is
 * what a control plane scanning repositories through a code host's API reads them with, starting
 * nothing and with no checkout; the CLI reads the same files through it (its `config-parity` test).
 *
 * Every value shaped like a credential is built when the test runs, never written whole in this
 * file, so that a secret scanner has nothing here to flag.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "../src/index";
import { severalNamesReason } from "../src/config/case-paths";
import {
  configuredServers,
  MAX_AGENT_FOLDER_ENTRIES,
  MAX_PROJECT_CONFIG_BYTES,
  PROJECT_AGENT_FOLDERS,
  PROJECT_CONFIG_FILES,
  parseConfigText,
  projectConfigFiles,
  type ProjectServers,
} from "../src/config/project";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The servers and skipped entries of a file that parsed, failing the test when it did not. */
function read(result: ProjectServers): Exclude<ProjectServers, { problem: string }> {
  if ("problem" in result) throw new Error(`expected the file to parse, and it did not: ${result.problem}`);
  return result;
}

const byName = (result: ProjectServers) => Object.fromEntries(read(result).servers.map((server) => [server.name, server]));

/** A value shaped like a live API key, made here rather than written in the file. */
const secret = (fill: string): string => ["sk", "live", fill.repeat(24)].join("_");

describe("each client's syntax", () => {
  it("takes a comment and a trailing comma in VS Code's mcp.json", () => {
    const text = ["{", "  // the team's servers", '  "servers": {', '    "docs": { "type": "http", "url": "https://docs.example.com/mcp", },', "  },", "}", ""].join("\n");
    expect(read(configuredServers("vscode", ".vscode/mcp.json", text, "project"))).toEqual({
      servers: [{ name: "docs", source: { client: "vscode", file: ".vscode/mcp.json", scope: "project" }, transport: { type: "http", url: "https://docs.example.com/mcp" } }],
      skipped: [],
    });
  });

  it("takes a comment in Gemini CLI's settings and refuses a trailing comma, as Gemini CLI does", () => {
    const commented = ['// Gemini CLI strips comments', '{ "mcpServers": { "gemini": { "command": "npx", "args": ["-y", "server"] } } }'].join("\n");
    expect(byName(configuredServers("gemini-cli", ".gemini/settings.json", commented, "project"))["gemini"]?.transport).toEqual({ type: "stdio", command: "npx", args: ["-y", "server"] });

    const trailing = '{ "mcpServers": { "gemini": { "command": "npx", } } }';
    const result = configuredServers("gemini-cli", ".gemini/settings.json", trailing, "project");
    expect(result).toEqual({ problem: expect.stringMatching(/^not valid JSON: .*\(line 1, column \d+\)$/) });
  });

  it.each([
    ["claude-code", ".mcp.json"],
    ["roo-code", ".roo/mcp.json"],
    ["kiro", ".kiro/settings/mcp.json"],
    ["amazon-q", ".amazonq/mcp.json"],
  ] as const)("reports a comment in %s's file, which its client's JSON.parse refuses", (client, path) => {
    const text = ['{', '  // not JSON', '  "mcpServers": { "a": { "command": "npx" } }', '}'].join("\n");
    expect(configuredServers(client, path, text, "project")).toEqual({ problem: expect.stringMatching(/^not valid JSON: .*\(line 2, column 3\)$/) });
  });

  it("reads Codex's TOML, its variables and its bearer token by name only", () => {
    vi.stubEnv("CODEX_LOCAL_TOKEN", secret("c"));
    vi.stubEnv("CODEX_REMOTE_BEARER", secret("b"));
    const text = [
      'model = "gpt-5"',
      "",
      "[mcp_servers.local]",
      'command = "npx"',
      'args = ["-y", "@scope/server@1.2.3"]',
      'env_vars = ["CODEX_LOCAL_TOKEN"]',
      'env = { MODE = "fast" }',
      "",
      "[mcp_servers.remote]",
      'url = "https://mcp.example.com/codex"',
      'bearer_token_env_var = "CODEX_REMOTE_BEARER"',
      'http_headers = { "X-Team" = "platform" }',
      'env_http_headers = { "X-Api-Key" = "CODEX_REMOTE_KEY" }',
    ].join("\n");
    const result = configuredServers("codex", ".codex/config.toml", text, "project");
    const servers = byName(result);
    expect(servers["local"]?.transport).toEqual({ type: "stdio", command: "npx", args: ["-y", "@scope/server@1.2.3"], envKeys: ["CODEX_LOCAL_TOKEN", "MODE"] });
    // `bearer_token_env_var` is the Authorization header, named; its variable's value goes nowhere.
    expect(servers["remote"]?.transport).toEqual({ type: "http", url: "https://mcp.example.com/codex", headerKeys: ["Authorization", "X-Api-Key", "X-Team"] });
    const written = JSON.stringify(result);
    for (const value of [secret("c"), secret("b"), "platform", "fast", "Bearer"]) expect(written).not.toContain(value);
  });

  it("says where Codex's TOML goes wrong, without quoting it", () => {
    const result = configuredServers("codex", ".codex/config.toml", `[mcp_servers.a]\ncommand = "${secret("t")}`, "project");
    expect(result).toEqual({ problem: expect.stringMatching(/^not valid TOML: .*\(line \d+, column \d+\)$/) });
    expect(JSON.stringify(result)).not.toContain(secret("t"));
  });

  it("reads a Kiro agent written in Markdown from its YAML front matter", () => {
    const text = [
      "---",
      "name: backend",
      "mcpServers:",
      "  kiro-md:",
      "    command: npx",
      '    args: ["-y", "@scope/server@1.2.3"]',
      "    env:",
      '      API_KEY: "${KIRO_KEY}"',
      "---",
      "You are a backend developer.",
      "",
    ].join("\n");
    expect(read(configuredServers("kiro", ".kiro/agents/backend.md", text, "project")).servers).toEqual([
      { name: "kiro-md", source: { client: "kiro", file: ".kiro/agents/backend.md", scope: "project" }, transport: { type: "stdio", command: "npx", args: ["-y", "@scope/server@1.2.3"], envKeys: ["API_KEY"] } },
    ]);
    // No front matter names no server; front matter that is not YAML is a problem, by line.
    expect(read(configuredServers("kiro", ".kiro/agents/plain.md", "Just a prompt.\n", "project")).servers).toEqual([]);
    expect(configuredServers("kiro", ".kiro/agents/broken.md", "---\nmcpServers: [\n---\n", "project")).toEqual({
      problem: expect.stringMatching(/^its front matter is not valid YAML: .*\(line \d+, column \d+\)$/),
    });
    // The same text in a JSON agent file is read as JSON.
    expect(configuredServers("kiro", ".kiro/agents/backend.json", text, "project")).toEqual({ problem: expect.stringMatching(/^not valid JSON: /) });
  });

  it("takes off a UTF-8 byte order mark, for every client", () => {
    const text = `\uFEFF${JSON.stringify({ mcpServers: { bom: { command: "node", args: ["server.mjs"] } } })}`;
    expect(read(configuredServers("claude-code", ".mcp.json", text, "project")).servers.map((server) => server.name)).toEqual(["bom"]);
    expect(parseConfigText("roo-code", ".roo/mcp.json", text)).toEqual({ ok: true, value: { mcpServers: { bom: { command: "node", args: ["server.mjs"] } } } });
  });

  it("reports a file larger than the CLI reads", () => {
    const text = JSON.stringify({ mcpServers: {}, padding: "x".repeat(MAX_PROJECT_CONFIG_BYTES) });
    expect(configuredServers("claude-code", ".mcp.json", text, "project")).toEqual({ problem: "is larger than 1 MB" });
  });
});

describe("what a server is reached by", () => {
  it("never holds a credential written literally in the file", () => {
    const header = secret("h");
    const env = secret("e");
    const argument = secret("a");
    const password = ["pw", "u".repeat(20)].join("-");
    const query = ["qk", "q".repeat(20)].join("-");
    const text = JSON.stringify({
      mcpServers: {
        remote: { type: "http", url: `https://deploy:${password}@mcp.example.com/mcp?api_key=${query}`, headers: { Authorization: `Bearer ${header}`, "X-Team": "platform" } },
        local: { command: "npx", args: ["-y", "@scope/server@1.2.3", "--api-key", argument], env: { API_KEY: env, MODE: "fast" } },
      },
    });
    const result = configuredServers("claude-code", ".mcp.json", text, "project");
    const servers = byName(result);
    expect(servers["remote"]?.transport).toEqual({ type: "http", url: "https://mcp.example.com/mcp", headerKeys: ["Authorization", "X-Team"] });
    expect(servers["local"]?.transport).toEqual({ type: "stdio", command: "npx", args: ["-y", "@scope/server@1.2.3", "--api-key", core.REDACTED], envKeys: ["API_KEY", "MODE"] });
    const written = JSON.stringify(result);
    for (const value of [header, env, argument, password, query, "Bearer", "deploy"]) expect(written).not.toContain(value);
  });

  it("keeps a placeholder as written, whatever the environment holds", () => {
    const filled = secret("v");
    vi.stubEnv("API_TOKEN", filled);
    vi.stubEnv("MCP_HOST", "filled.example.com");
    const text = JSON.stringify({
      mcpServers: {
        local: { command: "npx", args: ["-y", "@scope/server@1.2.3", "--token=${API_TOKEN}"], env: { TOKEN: "${API_TOKEN}" } },
        remote: { url: "https://${MCP_HOST}/mcp", headers: { Authorization: "Bearer ${API_TOKEN}" } },
      },
    });
    const result = configuredServers("claude-code", ".mcp.json", text, "project");
    const servers = byName(result);
    expect(servers["local"]?.transport).toEqual({ type: "stdio", command: "npx", args: ["-y", "@scope/server@1.2.3", "--token=${API_TOKEN}"], envKeys: ["TOKEN"] });
    expect(servers["remote"]?.transport).toEqual({ type: "http", url: "https://${MCP_HOST}/mcp", headerKeys: ["Authorization"] });
    const written = JSON.stringify(result);
    expect(written).not.toContain(filled);
    expect(written).not.toContain("filled.example.com");
  });

  it("skips an entry with no transport to audit, with the CLI's reason, and keeps one the CLI's environment decides", () => {
    const text = JSON.stringify({
      mcpServers: {
        socket: { type: "ws", url: "wss://ws.example.com/mcp" },
        "no-url": { type: "sse" },
        "no-command": { args: ["x"] },
        "not-an-entry": { command: "npx", args: "not a list" },
        prompted: { type: "http", url: "https://${input:host}/mcp" },
        helper: { type: "http", url: "https://mcp.example.com/helped", headersHelper: "./print-headers.sh" },
      },
    });
    const result = read(configuredServers("claude-code", ".mcp.json", text, "project"));
    expect(result.skipped).toEqual([
      { name: "socket", reason: "WebSocket transport is not supported by the MCP specification or the SDK" },
      { name: "no-url", reason: 'transport "sse" needs a url' },
      { name: "no-command", reason: "stdio server has no command" },
      { name: "not-an-entry", reason: expect.stringMatching(/^entry is not a server definition: /) },
    ]);
    // Neither is run here: one waits on an editor's prompt, the other runs a command for its headers.
    expect(result.servers.map((server) => [server.name, server.transport])).toEqual([
      ["prompted", { type: "http", url: "https://${input:host}/mcp" }],
      ["helper", { type: "http", url: "https://mcp.example.com/helped" }],
    ]);
  });

  it("skips what a client's own shape refuses, and a name the lock cannot key", () => {
    const zed = '{ "context_servers": { "from-extension": { "enabled": true, "settings": {} } } }';
    expect(read(configuredServers("zed", ".zed/settings.json", zed, "project")).skipped).toEqual([{ name: "from-extension", reason: expect.stringContaining("provided by a Zed extension") }]);
    const proto = '{ "mcpServers": { "__proto__": { "command": "npx" } } }';
    expect(read(configuredServers("claude-code", ".mcp.json", proto, "project")).skipped).toEqual([{ name: "__proto__", reason: "a server cannot be named __proto__; rename it" }]);
  });
});

describe("projectConfigFiles", () => {
  it("finds each client's file and agent files, in the order the CLI reads them", () => {
    const { files, problems } = projectConfigFiles([
      "README.md",
      ".devin/mcp_config.local.json",
      ".kiro/agents/backend.json",
      ".kiro/agents/frontend.md",
      ".amazonq/cli-agents/dev.json",
      ".codex/config.toml",
      ".vscode/mcp.json",
      ".mcp.json",
      ".agents/mcp_config.json",
    ]);
    expect(problems).toEqual([]);
    expect(files).toEqual([
      { client: "claude-code", path: ".mcp.json", scope: "project" },
      { client: "vscode", path: ".vscode/mcp.json", scope: "project" },
      { client: "codex", path: ".codex/config.toml", scope: "project" },
      { client: "antigravity", path: ".agents/mcp_config.json", scope: "project" },
      { client: "kiro", path: ".kiro/agents/backend.json", scope: "project" },
      { client: "kiro", path: ".kiro/agents/frontend.md", scope: "project" },
      { client: "amazon-q", path: ".amazonq/cli-agents/dev.json", scope: "project" },
      { client: "devin", path: ".devin/mcp_config.local.json", scope: "local" },
    ]);
  });

  it("finds a file under any case, as a client on macOS or Windows opens it, under its name as listed", () => {
    const { files, problems } = projectConfigFiles([".VSCode/MCP.json", ".Kiro/Agents/Backend.json", ".MCP.JSON"]);
    expect(problems).toEqual([]);
    expect(files).toEqual([
      { client: "claude-code", path: ".MCP.JSON", scope: "project" },
      { client: "vscode", path: ".VSCode/MCP.json", scope: "project" },
      { client: "kiro", path: ".Kiro/Agents/Backend.json", scope: "project" },
    ]);
  });

  it("reports two names that differ only in case, and reads neither", () => {
    const { files, problems } = projectConfigFiles([".cursor/mcp.json", ".Cursor/mcp.json", ".kiro/agents/a.json", ".Kiro/agents/b.json", ".roo/mcp.json"]);
    expect(files).toEqual([{ client: "roo-code", path: ".roo/mcp.json", scope: "project" }]);
    expect(problems).toEqual([
      { file: ".kiro/agents", reason: severalNamesReason([".Kiro/agents", ".kiro/agents"]), scope: "project" },
      { file: ".cursor/mcp.json", reason: severalNamesReason([".Cursor/mcp.json", ".cursor/mcp.json"]), scope: "project" },
    ]);
    expect(problems[1]?.reason).toMatch(/^is ".Cursor\/mcp.json" and ".cursor\/mcp.json" in this checkout, names that differ only in case/);
  });

  it("reads an agent folder one level deep, by its client's extensions, and nothing that is not a config file", () => {
    const { files, problems } = projectConfigFiles([
      "notes.txt",
      "docs/.mcp.json",
      "packages/web/.vscode/mcp.json",
      ".kiro/agents/notes.txt",
      ".kiro/agents/backend.json",
      ".kiro/agents/nested/deeper.json",
      ".kiro/agents/folder.json/inside.json",
      ".kiro/agents/README.MD",
      ".amazonq/cli-agents/prompt.md",
      ".kiro/settings/mcp.json",
    ]);
    expect(problems).toEqual([]);
    expect(files).toEqual([
      { client: "kiro", path: ".kiro/settings/mcp.json", scope: "project" },
      { client: "kiro", path: ".kiro/agents/backend.json", scope: "project" },
    ]);
  });

  it("does not read a listed folder as a file", () => {
    const { files, problems } = projectConfigFiles([".kiro/agents/folder.json", ".kiro/agents/folder.json/inside.json", ".mcp.json", ".mcp.json/x"]);
    expect(files).toEqual([]);
    expect(problems).toEqual([{ file: ".mcp.json", reason: "is a directory", scope: "project" }]);
  });

  it("reports an agent folder with more entries than any client holds, rather than reading part of it", () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `.amazonq/cli-agents/${String(index).padStart(4, "0")}.json`);
    const full = projectConfigFiles(names(MAX_AGENT_FOLDER_ENTRIES));
    expect(full.problems).toEqual([]);
    expect(full.files).toHaveLength(MAX_AGENT_FOLDER_ENTRIES);

    const over = projectConfigFiles([...names(MAX_AGENT_FOLDER_ENTRIES), ".amazonq/cli-agents/nested/one.json"]);
    expect(over.files).toEqual([]);
    expect(over.problems).toEqual([{ file: ".amazonq/cli-agents", reason: "holds more than 1,000 entries, so its agent files were not read", scope: "project" }]);
  });

  it("lists every committed file and folder the CLI reads, with paths from the repository's root", () => {
    expect(PROJECT_CONFIG_FILES.map((file) => file.path)).toContain(".devin/config.local.json");
    expect(PROJECT_AGENT_FOLDERS.map((folder) => folder.folder)).toEqual([".kiro/agents", ".amazonq/cli-agents"]);
    for (const { path } of PROJECT_CONFIG_FILES) expect(path).not.toMatch(/^\/|\\|^\.\//);
  });
});

describe("the package's root", () => {
  it("does not carry the config readers, so importing it loads no TOML or YAML parser", () => {
    for (const name of ["configuredServers", "projectConfigFiles", "parseConfigText", "readServerEntries", "lockTransport"]) expect(name in core).toBe(false);
  });
});
