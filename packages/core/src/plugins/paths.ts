/**
 * What a file in a plugin does, decided by its path.
 *
 * The lock holds a plugin's files as hashes, so the only thing anyone can know about a change
 * without fetching the plugin again is which file moved. Its path says what the file is for, by the
 * layout the clients load (Claude Code's plugin reference, which Copilot CLI and VS Code read too):
 *
 * - `context`: text the model is given -- a skill, a command, an agent's prompt, an output style.
 * - `code`: something that runs -- a hook, an MCP or LSP server definition, a monitor, an executable
 *   on the shell's PATH, a skill's script, a workflow, and the manifests that can declare any of
 *   these inline; and, anywhere in the plugin, a file whose name says a runtime executes or loads
 *   it, or decides what is installed to run (`server/index.mjs`, `requirements.txt`).
 * - `other`: everything else -- a README, an image, a theme, a data file.
 *
 * Devin's and Codex's layouts add a few of their own: Devin reads a root `hooks.json`, an always-on
 * `AGENTS.md` and triggered `rules/`, and its manifest at `.devin-plugin/plugin.json`; Codex reads
 * `.codex-plugin/plugin.json` and `.app.json`; both read the Agent Plugins `mcp.json` at the root.
 *
 * A change to the first two is high severity and to the third is low (decision 6 of the plugin
 * design). Here rather than in the CLI because the control plane ranks the same changes and has
 * to agree with the collector about every one of them.
 *
 * A manifest can point a component at a folder of its own choosing (`"commands": "./cmds"`). The
 * change that does so is to `.claude-plugin/plugin.json`, which is `code`; a later change to a file
 * in that folder is ranked by its path, which may say `other`. Every kind fails `check` whatever
 * its severity, so this ranks the file a reviewer reads first; it never decides whether one is read.
 *
 * A file whose name says nothing is ranked by its folder alone. An executable with no extension is
 * `code` in `bin/`, `scripts/`, `hooks/` or `monitors/`, and `other` anywhere else
 * (`server/launch`), and so is a file the plugin's own installer reads under a name of its choosing
 * (`runtime/locks/linux.txt`): the lock holds hashes, so nothing here can read the file for a
 * `#!` line or a magic number. The definition that runs one is `code`, so the change that starts
 * running it is high; a later change to the file itself is low.
 *
 * A path is ranked whatever its case. A client on macOS or Windows, whose filesystem ignores case,
 * opens `.mcp.json` and is given `.MCP.json`, and looks in `.claude-plugin/` and reads
 * `.Claude-Plugin/`. Ranked by its exact case, an update that renamed one of them and added a
 * server or a hook there was `other`, low, on both sides of the rename. Found in a security review.
 */

export type PluginFileRole = "context" | "code" | "other";

/** The marketplace's entry for the plugin, which the lock pins as a file of its own. */
export const MARKETPLACE_ENTRY_FILE = "marketplace-entry.json";

/**
 * Paths whose contents run, or decide what runs. Matched before `context`, so a script inside a
 * skill folder is code. A pattern ending in `/` matches everything under that folder.
 */
export const PLUGIN_CODE_PATHS: readonly string[] = [
  // An entry under strict mode adds hooks, and with no plugin.json it is the manifest.
  MARKETPLACE_ENTRY_FILE,
  // Manifests: inline hooks, mcpServers, lspServers and monitors, and paths to every component.
  ".claude-plugin/plugin.json",
  "plugin.json",
  ".plugin/plugin.json",
  ".github/plugin/plugin.json",
  ".devin-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "hooks/",
  // Devin's hooks file, at the plugin root rather than in `hooks/`.
  "hooks.json",
  ".mcp.json",
  // The Agent Plugins MCP file, which Devin and Codex read.
  "mcp.json",
  // Codex's mapping of the plugin to registered MCP servers.
  ".app.json",
  ".lsp.json",
  "monitors/",
  "bin/",
  // Where hooks and servers keep what they call, by the reference's own example layout.
  "scripts/",
  "workflows/",
];

/**
 * Extensions of files a runtime executes or loads, `code` wherever they are in the plugin: an
 * in-plugin MCP server runs from a folder of the plugin's choosing (`node
 * ${CLAUDE_PLUGIN_ROOT}/server/index.mjs`), which no folder rule can name. The runtimes are the ones
 * the 36 in-plugin servers measured on 8 December 2026 start with (`node` 25, `bun` 5, `python` 2,
 * and 4 shell launchers that start Node or a Go binary; one Node server goes on to Python and one
 * to a .NET binary), and the ones hooks are written in, Windows' included. Lowercase; a name is
 * compared in lowercase.
 */
export const PLUGIN_CODE_EXTENSIONS: readonly string[] = [
  // JavaScript and TypeScript, as Node and Bun run them (Bun runs `server.ts` as it is).
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  // Python: source, compiled, a zip application, and a wheel an installer unpacks into a venv.
  ".py",
  ".pyw",
  ".pyc",
  ".pyz",
  ".whl",
  // Shell, PowerShell and batch launchers.
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".psm1",
  ".bat",
  ".cmd",
  // Ruby, and a gem's specification, which is Ruby.
  ".rb",
  ".gemspec",
  ".jar",
  ".wasm",
  // Native: a shared library (`.so` with or without a version), a Node addon, an executable.
  ".so",
  ".dylib",
  ".dll",
  ".node",
  ".exe",
  // A bundled MCP server, which is extracted and started.
  ".mcpb",
  ".dxt",
];

/**
 * Files that decide what is installed or fetched to run, `code` wherever they are in the plugin:
 * dependency manifests and lockfiles, the settings that pick the registry they come from (a
 * project's `.npmrc`, `.yarnrc.yml`, `bunfig.toml` and `uv.toml`, which `lock/source.ts` in the CLI
 * reads for a configured server for the same reason), and a container's build file. Lowercase.
 * `requirements*.txt`, `pylock.*.toml` and `Dockerfile.*` are matched by pattern as well.
 */
export const PLUGIN_CODE_NAMES: readonly string[] = [
  // npm, Yarn, pnpm and Bun. Claude Code installs a plugin's `package.json` before anything loads it.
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
  // Python: pip, uv, Poetry, Pipenv and the standard lock (PEP 751).
  "requirements.txt",
  "pyproject.toml",
  "uv.lock",
  "uv.toml",
  "poetry.lock",
  "pipfile",
  "pipfile.lock",
  "pylock.toml",
  // Ruby's Bundler.
  "gemfile",
  "gemfile.lock",
  // A container built from the plugin.
  "dockerfile",
  "containerfile",
];

/** Paths whose contents reach the model. */
export const PLUGIN_CONTEXT_PATHS: readonly string[] = [
  "skills/",
  "commands/",
  "agents/",
  "output-styles/",
  "SKILL.md",
  // Devin: an always-on rule injected into every session, and triggered rules.
  "AGENTS.md",
  "rules/",
];

/**
 * A skill's own scripts, wherever the skill is: `skills/<name>/scripts/...`, run when the model runs
 * them. By segments rather than a regular expression, so a long path costs one pass over it.
 */
function skillScript(path: string): boolean {
  const parts = path.split("/");
  const skills = parts.indexOf("skills");
  if (skills < 0) return false;
  // A `scripts` folder at least one folder below `skills/`, holding the file.
  const scripts = parts.indexOf("scripts", skills + 2);
  return scripts > 0 && scripts < parts.length - 1;
}

const CODE_EXTENSIONS = new Set(PLUGIN_CODE_EXTENSIONS);
const CODE_NAMES = new Set(PLUGIN_CODE_NAMES);
/** `requirements-dev.txt`, `pylock.linux.toml`, `Dockerfile.server`, `server.dockerfile`. */
const CODE_NAME_PATTERN = /^(?:requirements[^/]*\.txt|pylock\.[^/]+\.toml|(?:docker|container)file\.[^/]+|[^/]+\.(?:docker|container)file)$/;
/** A shared library with its version after the extension: `libssl.so.3`. */
const VERSIONED_LIBRARY = /\.so(?:\.\d+)+$/;
/** Compression around a file, which is decompressed and then run: codex-security's `mcp/server.mjs.br`. */
const COMPRESSED = /\.(?:br|gz|zst)$/;

/** Whether the file's own name says it runs, or decides what is installed to run, wherever it is. */
function codeByName(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (CODE_NAMES.has(name) || CODE_NAME_PATTERN.test(name)) return true;
  const inner = name.replace(COMPRESSED, "");
  if (VERSIONED_LIBRARY.test(inner)) return true;
  // After the first character, so a dotfile (`.zshrc`) is not taken for its extension.
  const dot = inner.lastIndexOf(".");
  return dot > 0 && CODE_EXTENSIONS.has(inner.slice(dot));
}
/** A skill anywhere: a manifest's `skills` key adds folders beside `skills/`, and each holds SKILL.md files. Folded. */
const SKILL_FILE = /(?:^|\/)skill\.md$/;

/**
 * A path as a filesystem that ignores case compares it, near enough: composed, and case folded both
 * ways, as the CLI's `lib/case-paths.ts` finds a file. Every pattern here is compared folded.
 */
function folded(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase();
}

const CODE_PATHS = PLUGIN_CODE_PATHS.map(folded);
const CONTEXT_PATHS = PLUGIN_CONTEXT_PATHS.map(folded);

function matches(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => (pattern.endsWith("/") ? path.startsWith(pattern) : path === pattern));
}

/** What the file at this path inside a plugin does, whatever its case. The path uses `/` and has no leading `./`. */
export function pluginFileRole(path: string): PluginFileRole {
  const compared = folded(path);
  if (matches(compared, CODE_PATHS) || skillScript(compared) || codeByName(compared)) return "code";
  if (matches(compared, CONTEXT_PATHS) || SKILL_FILE.test(compared)) return "context";
  return "other";
}

/*
 * Where each client looks for a marketplace's and a plugin's manifest in a repository. Moved here
 * from the CLI's plugin resolver so the control plane, reading a repository's committed files, knows
 * the same names: a repository that commits one of these is itself a marketplace or a plugin.
 */

/** Where each client looks for \`marketplace.json\` in a repository whose source names no \`path\`. */
export const MARKETPLACE_FILES: Readonly<Record<string, readonly string[]>> = {
  "claude-code": [".claude-plugin/marketplace.json"],
  // Copilot CLI's plugin reference, in the order it checks them.
  copilot: ["marketplace.json", ".plugin/marketplace.json", ".github/plugin/marketplace.json", ".claude-plugin/marketplace.json"],
};

/** Where each client looks for a plugin's own manifest, for its \`version\`. */
export const MANIFEST_FILES: readonly string[] = [".claude-plugin/plugin.json", "plugin.json", ".plugin/plugin.json", ".github/plugin/plugin.json"];

/** Where Codex reads a marketplace: its own files, then the Claude and Cursor ones it also reads. */
export const CODEX_MARKETPLACE_FILES: readonly string[] = [".agents/plugins/marketplace.json", ".agents/plugins/api_marketplace.json", ".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json"];
/** Where Codex reads a plugin's manifest, for its version: the portable root manifest, then its compatibility ones. */
export const CODEX_MANIFEST_FILES: readonly string[] = ["plugin.json", ".codex-plugin/plugin.json", ".claude-plugin/plugin.json"];
