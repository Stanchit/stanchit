/**
 * One reading of a repository's config files, not two.
 *
 * A control plane scanning repositories through a code host's API reads their committed MCP configs
 * with @stanchit/core (`projectConfigFiles`, `configuredServers`), from the files' text and starting
 * nothing. This holds it to what the CLI's discovery reads from the same files on disk: the same
 * files, in the same order, and for each file the same servers reached the same way, as the lock
 * writes it, and the same entries skipped for the same reasons. A server the CLI does not start,
 * for want of a variable or because it runs a command for its headers, is compared by the
 * transport the CLI records for it all the same (`UnsupportedServerError.transport`).
 *
 * The CLI reads each file with its placeholders' variables unset and again with them set, which the
 * core's reading must not notice. An `envFile` is not among the fixtures: the variables it adds
 * come from a file a repository rarely commits, and the core reads only the config file.
 *
 * Every value shaped like a credential is built when the test runs, never written whole here.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { configuredServers, MAX_PROJECT_CONFIG_BYTES, projectConfigFiles, type ProjectConfigFile } from "@stanchit/core/config/project";
import type { LockedTransport } from "@stanchit/core/lock/types";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { discoverServers, type Discovery } from "../src/config/discover";
import { lockTransport } from "../src/lock/build";
import { MAX_CONFIG_BYTES } from "../src/lock/files";

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));

/** The fixture projects with config files of their own. */
const PROJECTS = ["project", "clients/project", "devin/project", "devin/legacy", "devin/both"];

/** Every variable that moves a client's own file, unset, so the machine running the tests cannot. */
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
];

const secret = (fill: string): string => ["sk", "live", fill.repeat(24)].join("_");

/**
 * A project made here, for what the fixtures do not hold: credentials written literally, a byte
 * order mark, a Kiro agent in Markdown, Codex's variables named for a header, and entries with
 * nothing to audit.
 */
function syntheticProject(): Record<string, string> {
  return {
    ".mcp.json": JSON.stringify(
      {
        mcpServers: {
          literal: {
            type: "http",
            url: `https://deploy:${["pw", "u".repeat(20)].join("-")}@mcp.example.com/mcp?api_key=${["qk", "q".repeat(20)].join("-")}`,
            headers: { Authorization: `Bearer ${secret("h")}` },
          },
          "literal-stdio": { command: "npx", args: ["-y", "@scope/server@1.2.3", "--api-key", secret("a")], env: { API_KEY: secret("e") } },
          placeholder: { command: "npx", args: ["--token=${PARITY_API_TOKEN}"], env: { TOKEN: "${PARITY_API_TOKEN}" } },
          prompted: { type: "http", url: "https://${input:host}/mcp" },
          helper: { type: "http", url: "https://mcp.example.com/helped", headersHelper: "./print-headers.sh" },
          socket: { type: "ws", url: "wss://ws.example.com/mcp" },
          "no-url": { type: "sse" },
          "no-command": { args: ["x"] },
          "not-an-entry": { command: "npx", args: "not a list" },
        },
      },
      null,
      2,
    ),
    ".vscode/mcp.json": `\uFEFF{\n  // a comment, and a trailing comma\n  "servers": {\n    "vscode-remote": { "type": "http", "url": "https://\${PARITY_HOST}/mcp", "headers": { "X-Key": "\${PARITY_API_TOKEN}" } },\n  },\n}\n`,
    ".codex/config.toml": [
      "[mcp_servers.codex-local]",
      'command = "npx"',
      'args = ["-y", "@scope/server@1.2.3"]',
      'env_vars = ["PARITY_CODEX_TOKEN"]',
      "",
      "[mcp_servers.codex-remote]",
      'url = "https://mcp.example.com/codex"',
      'bearer_token_env_var = "PARITY_CODEX_BEARER"',
      'env_http_headers = { "X-Api-Key" = "PARITY_CODEX_KEY" }',
    ].join("\n"),
    ".kiro/agents/backend.md": ["---", "mcpServers:", "  kiro-md:", "    command: npx", '    args: ["-y", "@scope/server@1.2.3"]', "    env:", '      API_KEY: "${PARITY_KIRO_KEY}"', "---", "A prompt.", ""].join("\n"),
    ".kiro/agents/notes.txt": "not an agent",
    ".kiro/agents/nested/deeper.json": '{ "mcpServers": { "too-deep": { "command": "npx" } } }',
    ".zed/settings.json": '{ "context_servers": { "from-extension": { "enabled": true } } }',
    ".gemini/settings.json": '// a comment\n{ "mcpServers": { "gemini-remote": { "httpUrl": "https://mcp.example.com/gemini" } } }',
    ".devin/mcp_config.local.json": '{ "mcpServers": { "devin-local": { "command": "node", "args": ["local.mjs"] } } }',
  };
}

const dirs: string[] = [];
async function temporary(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** Every file under `root`, `/`-separated from it, as a code host lists a repository's. */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

async function writeProject(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  }
}

/** The variables a project's files name, in a placeholder, in Codex's lists or as a bare `$NAME`. */
function variablesNamed(texts: string[]): string[] {
  const names = new Set<string>();
  for (const text of texts) for (const [name] of text.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) names.add(name);
  return [...names].sort();
}

/** What the CLI records for one file's servers: each by name, with its transport as the lock writes it, and each skipped entry with no transport by its reason. */
function cliRecords(discovery: Discovery): { servers: Array<{ name: string; transport: LockedTransport }>; skipped: Array<{ name: string; reason: string }>; sources: unknown[] } {
  const servers = [
    ...discovery.servers.map((server) => ({ name: server.name, transport: lockTransport(server) })),
    ...discovery.skipped.flatMap((error) => (error.transport === undefined ? [] : [{ name: error.serverName, transport: error.transport }])),
  ];
  const skipped = discovery.skipped.flatMap((error) => (error.transport === undefined ? [{ name: error.serverName, reason: error.message }] : []));
  return { servers: sortByName(servers), skipped: sortByName(skipped), sources: discovery.servers.map((server) => ({ name: server.name, ...server.source })) };
}

const sortByName = <T extends { name: string }>(items: T[]): T[] => [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** Discovery with no person's files in reach and `env` set (undefined: unset). */
async function discover(projectRoot: string, home: string, env: Record<string, string | undefined>): Promise<Discovery> {
  vi.stubEnv("HOME", home);
  for (const name of LOCATIONS) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  try {
    return await discoverServers(projectRoot, [], { userConfigs: true });
  } finally {
    vi.unstubAllEnvs();
  }
}

describe("a repository's config files, read by the core and by the CLI", () => {
  let home: string;
  /** Servers the CLI starts with the variables set, less those it starts without them. */
  let startedOnlyWithVariables = 0;
  const roots: Array<{ label: string; root: string }> = PROJECTS.map((project) => ({ label: project, root: join(FIXTURES, project) }));

  beforeAll(async () => {
    home = await temporary("stanchit-parity-home-");
    const synthetic = await temporary("stanchit-parity-project-");
    await writeProject(synthetic, syntheticProject());
    roots.push({ label: "a project made here", root: synthetic });
  });

  it("bounds a committed file alike", () => {
    expect(MAX_PROJECT_CONFIG_BYTES).toBe(MAX_CONFIG_BYTES);
  });

  it("covers every client syntax and scope the core reads", async () => {
    const files = (await Promise.all(roots.map(async ({ root }) => projectConfigFiles(await listFiles(root)).files))).flat();
    expect(new Set(files.map((file) => file.client))).toEqual(new Set(["claude-code", "vscode", "cursor", "zed", "codex", "gemini-cli", "roo-code", "kiro", "amazon-q", "devin", "antigravity"]));
    expect(new Set(files.map((file) => file.scope))).toEqual(new Set(["project", "local"]));
  });

  it.each(PROJECTS.concat("a project made here"))("finds the files the CLI reads, in its order, in %s", async (label) => {
    const { root } = roots.find((entry) => entry.label === label)!;
    const found = projectConfigFiles(await listFiles(root));
    const discovery = await discover(root, home, {});
    expect(found.problems).toEqual([]);
    expect(discovery.problems).toEqual([]);
    expect(found.files.map((file) => file.path)).toEqual(discovery.filesRead.map((path) => relative(root, path).split(sep).join("/")));
  });

  it.each(PROJECTS.concat("a project made here"))("reads each file's servers as the CLI does, whatever the environment holds, in %s", async (label) => {
    const { root } = roots.find((entry) => entry.label === label)!;
    const { files } = projectConfigFiles(await listFiles(root));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) await compareFile(root, file);
  });

  it("compared servers the CLI starts only once their variables are set, and not only ones it skips", () => {
    expect(startedOnlyWithVariables).toBeGreaterThan(0);
  });

  /** One file, alone in a project of its own so that no other file's definitions are merged with it. */
  async function compareFile(root: string, file: ProjectConfigFile): Promise<void> {
    const text = await readFile(join(root, ...file.path.split("/")), "utf8");
    const alone = await temporary("stanchit-parity-file-");
    await writeProject(alone, { [file.path]: text });

    const core = configuredServers(file.client, file.path, text, file.scope);
    if ("problem" in core) throw new Error(`${file.path}: the core could not read it: ${core.problem}`);
    const fromCore = {
      servers: sortByName(core.servers.map(({ name, transport }) => ({ name, transport }))),
      skipped: sortByName(core.skipped),
    };

    const variables = variablesNamed([text]);
    const unset = Object.fromEntries(variables.map((name) => [name, undefined]));
    const set = Object.fromEntries(variables.map((name) => [name, `parity-${name.toLowerCase()}`]));
    for (const env of [unset, set]) {
      const discovery = await discover(alone, home, env);
      startedOnlyWithVariables += (env === set ? 1 : -1) * discovery.servers.length;
      expect(discovery.problems, file.path).toEqual([]);
      expect(discovery.conflicts, file.path).toEqual([]);
      expect(discovery.filesRead.map((path) => relative(alone, path).split(sep).join("/")), file.path).toEqual([file.path]);
      const fromCli = cliRecords(discovery);
      expect({ servers: fromCore.servers, skipped: fromCore.skipped }, file.path).toEqual({ servers: fromCli.servers, skipped: fromCli.skipped });
      // Where the CLI pins a server, it names the same file, client and scope.
      const sources = core.servers.map(({ name, source }) => ({ name, ...source }));
      for (const source of fromCli.sources) expect(sources, file.path).toContainEqual(source);
    }

    // Nothing the file holds literally as a credential reaches what the core returns.
    const written = JSON.stringify(core);
    for (const fill of ["h", "a", "e"]) expect(written).not.toContain(secret(fill));
  }
});
