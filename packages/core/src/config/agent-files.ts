/**
 * What a repository commits for its agents besides MCP configs, read from the repository's files as
 * the CLI reads a checkout: the plugins its settings turn on and the marketplaces they name, the
 * hooks those settings run, whether the repository is itself a plugin or a marketplace, and the
 * skill and instruction files that reach the model. Nothing is run and nothing is fetched.
 *
 * Every path list and rule here is the CLI's, moved from its modules so the control plane, reading a
 * repository out of git, finds what the collector finds on disk: the instruction files and folders
 * (`instructions/scan.ts`), the settings files and how they turn plugins on (`plugins/settings.ts`),
 * the marketplace and manifest names (`plugins/paths.ts`), and the digest a file is pinned by
 * (`lock/file-digest.ts`). One rule is new: the hooks a settings file runs, which the CLI does not
 * read yet; it reads the same files.
 *
 * Only the repository's root, as the CLI reads only a project's root: a package's own `AGENTS.md`
 * or `.claude/skills/` is not read, as client configs in subfolders are not. Every read is bounded:
 * a file of at most 1 MB, and the whole read stops after a number of files and bytes and says where.
 */
import { hashContent } from "../lock/file-digest";
import { pluginKey, type LockClient } from "../lock/types";
import { stableKey } from "../lock/canonical";
import { CODEX_MANIFEST_FILES, CODEX_MARKETPLACE_FILES, MANIFEST_FILES, MARKETPLACE_FILES, pluginFileRole } from "../plugins/paths";
import { steeringSignals, type SteeringSignal } from "../risk/steering";
import { folded, listedLocator, severalNamesReason } from "./case-paths";
import { jsonReason, parseJsonc, withoutBom } from "./jsonc";

/* ------------------------------------------------------------------ instruction files */

/** Read from the project's root as they are. */
export const INSTRUCTION_FILES: readonly string[] = ["AGENTS.md", "CLAUDE.md"];

/**
 * Folders whose files reach the model, each with the folder its files are ranked from:
 * `.claude/skills/deploy/SKILL.md` is ranked as `skills/deploy/SKILL.md`, the path it would have in
 * a plugin. The project skill folders of Claude Code, Copilot CLI, Zed and the Agent Skills layout,
 * and the command and subagent prompt folders Copilot CLI loads.
 */
export const INSTRUCTION_FOLDERS: ReadonlyArray<{ folder: string; base: string }> = [
  { folder: ".claude/skills", base: ".claude" },
  { folder: ".agents/skills", base: ".agents" },
  { folder: ".github/skills", base: ".github" },
  { folder: ".claude/commands", base: ".claude" },
  { folder: ".claude/agents", base: ".claude" },
  { folder: ".github/agents", base: ".github" },
];

export interface InstructionLimits {
  /** Folder entries looked at, across every folder. */
  entries: number;
  /** Files read. */
  files: number;
  /** Bytes in one file; a larger one is named and not read. */
  fileBytes: number;
  /** Bytes read in all. */
  totalBytes: number;
  /** Passages listed for one file; the rest are counted. */
  signalsPerFile: number;
}

/*
 * Far past any project's skills, and quick at the worst: the steering scan reads a megabyte of
 * prose in about 10 ms, and of text built to be slow in about 60.
 */
export const INSTRUCTION_LIMITS: InstructionLimits = {
  entries: 10_000,
  files: 1_000,
  fileBytes: 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  signalsPerFile: 20,
};

/** Text as a client reads it: one byte order mark at the start is the encoding, not a character, and CRLF is LF, as file pins read it. */
export function normalizedText(text: string): string {
  return (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, "\n");
}

/* ------------------------------------------------------------------ plugin settings */

/** The settings files read, in the order their names go into a lock, with the client each belongs to. */
export const PLUGIN_SETTINGS_FILES: ReadonlyArray<{ file: string; client: LockClient }> = [
  { file: ".claude/settings.json", client: "claude-code" },
  { file: ".github/copilot/settings.json", client: "copilot" },
];

/** A plugin the settings turn on: `enabledPlugins["name@marketplace"] === true`. */
export interface EnabledPlugin {
  /** The subject key: `plugin:name@marketplace`. */
  key: string;
  name: string;
  marketplace: string;
  /** Every settings file that enables it, in `PLUGIN_SETTINGS_FILES` order. */
  files: string[];
  /** The client of the first of them. */
  client: LockClient;
}

/** A marketplace as a settings file declares it under `extraKnownMarketplaces`. */
export interface DeclaredMarketplace {
  name: string;
  /** The `source` object, as written. */
  source: unknown;
  /** The settings file that declares it, and the client that file belongs to. */
  file: string;
  client: LockClient;
}

/** A settings file as read: parsed, or present and unreadable with the reason. */
export type SettingsFile = { file: string; client: LockClient; value: unknown } | { file: string; client: LockClient; reason: string };

export interface PluginSettings {
  enabled: EnabledPlugin[];
  marketplaces: Map<string, DeclaredMarketplace>;
  /** Marketplaces declared differently in two files. Their plugins are not pinned. */
  conflicts: Map<string, string[]>;
  /** Settings files that exist and could not be read, or say something that is not a setting. */
  problems: Array<{ file: string; reason: string }>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A member the object has itself: a key called `constructor` is a key like any other. */
function own(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Letters, digits, `.`, `_` and `-`, starting with a letter or digit: what Claude Code accepts on either side of the `@`. */
const ID_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `name@marketplace`, split at the last `@`, or nothing when it is not one. */
export function splitPluginId(id: string): { name: string; marketplace: string } | undefined {
  const at = id.lastIndexOf("@");
  if (at <= 0) return undefined;
  const name = id.slice(0, at);
  const marketplace = id.slice(at + 1);
  return ID_PART.test(name) && ID_PART.test(marketplace) ? { name, marketplace } : undefined;
}

/**
 * A settings file's text as its client reads it: JSON, and on a second try JSON with comments and
 * trailing commas. Reading a file its client would refuse finds plugins the client would not load,
 * which pins more than it needs to; refusing a file its client reads would pin less than it should.
 */
export function parseSettingsText(text: string): { value: unknown } | { reason: string } {
  const body = withoutBom(text);
  try {
    return { value: JSON.parse(body) as unknown };
  } catch (strict) {
    try {
      return { value: parseJsonc(body) };
    } catch {
      return { reason: `not valid JSON: ${jsonReason(strict, body)}` };
    }
  }
}

/**
 * Which plugins the settings files turn on and which marketplaces they declare, read as one, in the
 * order the files are given (`PLUGIN_SETTINGS_FILES` order): a plugin enabled in either is one
 * plugin with both files named, and a marketplace declared differently in the two is a conflict.
 */
export function pluginSettings(files: readonly SettingsFile[]): PluginSettings {
  const enabled = new Map<string, EnabledPlugin>();
  const marketplaces = new Map<string, DeclaredMarketplace>();
  const conflicts = new Map<string, string[]>();
  const problems: PluginSettings["problems"] = [];

  for (const read of files) {
    const { file, client } = read;
    if ("reason" in read) {
      problems.push({ file, reason: read.reason });
      continue;
    }
    if (!isObject(read.value)) {
      problems.push({ file, reason: "not a JSON object" });
      continue;
    }
    const settings = read.value;

    /*
     * `additionalMarketplaces` is Claude Code's other spelling of the key; with both in one file it
     * reads the canonical one and ignores the alias, and so does this.
     */
    const declared = isObject(own(settings, "extraKnownMarketplaces")) ? own(settings, "extraKnownMarketplaces") : own(settings, "additionalMarketplaces");
    if (declared !== undefined && !isObject(declared)) problems.push({ file, reason: "extraKnownMarketplaces is not an object" });
    for (const [name, entry] of Object.entries(isObject(declared) ? declared : {})) {
      const source = isObject(entry) ? own(entry, "source") : undefined;
      const existing = marketplaces.get(name);
      if (existing === undefined) {
        marketplaces.set(name, { name, source, file, client });
      } else if (stableKey(existing.source ?? null) !== stableKey(source ?? null)) {
        conflicts.set(name, [existing.file, file]);
      }
    }

    const plugins = own(settings, "enabledPlugins");
    if (plugins !== undefined && !isObject(plugins)) problems.push({ file, reason: "enabledPlugins is not an object" });
    for (const [id, on] of Object.entries(isObject(plugins) ? plugins : {})) {
      // Only `true` turns a plugin on. `false` is how a project keeps one off, and nothing else is a value the clients accept.
      if (on !== true) continue;
      const parts = splitPluginId(id);
      if (!parts) {
        problems.push({ file, reason: `enabledPlugins names ${JSON.stringify(id)}, which is not a plugin id (name@marketplace)` });
        continue;
      }
      const key = pluginKey(parts.name, parts.marketplace);
      const existing = enabled.get(key);
      if (existing) existing.files.push(file);
      else enabled.set(key, { key, ...parts, files: [file], client });
    }
  }

  // Maps rather than records, so a marketplace called `constructor` or `__proto__` is a name like any other.
  return { enabled: [...enabled.values()].sort((a, b) => a.key.localeCompare(b.key)), marketplaces, conflicts, problems };
}

/* ------------------------------------------------------------------ hooks */

/**
 * A hook a settings file runs: on which event, for which tools (`matcher`), and what it runs. A
 * command is kept as written, which is text someone committed: whoever shows it shows it as text.
 */
export interface SettingsHook {
  file: string;
  event: string;
  matcher?: string;
  /** `command`, `prompt`, or whatever a newer client names. */
  type: string;
  command?: string;
  prompt?: string;
  timeout?: number;
  /** Set when the command or prompt was longer than `HOOK_TEXT_CHARACTERS` and only its start is kept. */
  truncated?: true;
}

/** Hooks kept from one settings file, and characters of one command or prompt. Far past any project's. */
export const HOOK_LIMITS = { perFile: 200, text: 4_000 } as const;

/**
 * The hooks one settings file runs, as Claude Code's settings write them:
 * `{ "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "…" }] }] } }`.
 * Read from the same files `pluginSettings` reads. Something that is not that shape is a problem,
 * said, and the rest of the file is still read.
 */
export function settingsHooks(file: string, value: unknown): { hooks: SettingsHook[]; problems: Array<{ file: string; reason: string }> } {
  const hooks: SettingsHook[] = [];
  const problems: Array<{ file: string; reason: string }> = [];
  if (!isObject(value)) return { hooks, problems };
  const declared = own(value, "hooks");
  if (declared === undefined) return { hooks, problems };
  if (!isObject(declared)) return { hooks, problems: [{ file, reason: "hooks is not an object" }] };
  const cut = (text: string): { text: string; truncated: boolean } => (text.length > HOOK_LIMITS.text ? { text: text.slice(0, HOOK_LIMITS.text), truncated: true } : { text, truncated: false });
  let left = 0;
  for (const [event, groups] of Object.entries(declared)) {
    if (!Array.isArray(groups)) {
      problems.push({ file, reason: `hooks.${event} is not a list` });
      continue;
    }
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(own(group, "hooks"))) {
        problems.push({ file, reason: `an entry in hooks.${event} has no list of hooks` });
        continue;
      }
      const matcher = own(group, "matcher");
      for (const hook of own(group, "hooks") as unknown[]) {
        if (!isObject(hook) || typeof own(hook, "type") !== "string") {
          problems.push({ file, reason: `a hook in hooks.${event} has no type` });
          continue;
        }
        if (hooks.length >= HOOK_LIMITS.perFile) {
          left += 1;
          continue;
        }
        const command = typeof own(hook, "command") === "string" ? cut(own(hook, "command") as string) : undefined;
        const prompt = typeof own(hook, "prompt") === "string" ? cut(own(hook, "prompt") as string) : undefined;
        const timeout = own(hook, "timeout");
        hooks.push({
          file,
          event,
          ...(typeof matcher === "string" ? { matcher } : {}),
          type: own(hook, "type") as string,
          ...(command ? { command: command.text } : {}),
          ...(prompt ? { prompt: prompt.text } : {}),
          ...(typeof timeout === "number" && Number.isFinite(timeout) ? { timeout } : {}),
          ...(command?.truncated || prompt?.truncated ? { truncated: true as const } : {}),
        });
      }
    }
  }
  if (left > 0) problems.push({ file, reason: `names ${left} more hooks than the ${HOOK_LIMITS.perFile} read` });
  return { hooks, problems };
}

/* ------------------------------------------------------------------ the repository */

/** A file that reaches the model: an instruction file, or a skill's, command's or subagent's. */
export interface AgentTextFile {
  file: string;
  kind: "instructions" | "skill" | "command" | "agent";
  /** A skill's folder, a command's or subagent's file name without its extension. */
  name?: string;
  /** As a file pin hashes it (`hashContent`). */
  digest: string;
  /** Passages addressed to the model, as the CLI's \`check\` lists them; at most `signalsPerFile`. */
  signals: SteeringSignal[];
  /** How many more were found and not listed. Absent when none were left out. */
  more?: number;
}

/** The repository is itself a plugin, or a marketplace of them: it commits a manifest a client reads. */
export interface AgentManifest {
  kind: "plugin" | "marketplace";
  file: string;
  /** The manifest's own `name`, when it gives one. */
  name?: string;
  /** For a marketplace, how many plugins it lists. */
  plugins?: number;
  digest: string;
}

export interface RepositoryAgentFiles {
  instructions: AgentTextFile[];
  plugins: EnabledPlugin[];
  marketplaces: DeclaredMarketplace[];
  hooks: SettingsHook[];
  manifests: AgentManifest[];
  /** Files found and not read, and why, said as the end of a sentence about the file. */
  problems: Array<{ file: string; reason: string }>;
  /** Where a limit on the whole read stopped it, when one did, said to follow "The read". */
  stopped?: string;
}

/** A file's text, or why it could not be read, as the end of a sentence about it: "is larger than 1 MB". */
export type ReadText = (path: string) => Promise<string | { problem: string }>;

const MANIFEST_PATHS: readonly string[] = [...new Set([...MANIFEST_FILES, ...CODEX_MANIFEST_FILES])];
const MARKETPLACE_PATHS: readonly string[] = [...new Set([...Object.values(MARKETPLACE_FILES).flat(), ...CODEX_MARKETPLACE_FILES])];

/** What a file in an instruction folder is, by its folder. */
function kindOf(folder: string): AgentTextFile["kind"] {
  if (folder.endsWith("/skills")) return "skill";
  if (folder.endsWith("/commands")) return "command";
  return "agent";
}

/** A skill's folder, or a command's or subagent's file name without its extension. */
function nameOf(kind: AgentTextFile["kind"], within: string): string | undefined {
  if (kind === "instructions") return undefined;
  const parts = within.split("/");
  if (kind === "skill" && parts.length > 1) return parts[0];
  const last = parts[parts.length - 1] ?? "";
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(0, dot) : last;
}

/**
 * Which of a repository's files to read: its settings files, its instruction files, the files of its
 * instruction folders that reach the model, and its plugin and marketplace manifests. Each matched
 * ignoring case, as a client on macOS or Windows opens it. A caller that can only fetch what it asks
 * for (a code host's API) fetches these and nothing else.
 */
export function agentFilePaths(paths: readonly string[]): string[] {
  const locate = listedLocator(paths);
  const wanted = new Set<string>();
  const add = (written: string) => {
    const found = locate(written);
    if (found.found === "one") wanted.add(found.path);
    if (found.found === "several") for (const path of found.paths) wanted.add(path);
  };
  for (const { file } of PLUGIN_SETTINGS_FILES) add(file);
  for (const file of INSTRUCTION_FILES) add(file);
  for (const file of [...MANIFEST_PATHS, ...MARKETPLACE_PATHS]) add(file);
  for (const { folder, base } of INSTRUCTION_FOLDERS) {
    const prefix = `${folded(folder)}/`;
    for (const path of paths) {
      if (folded(path).startsWith(prefix) && pluginFileRole(path.slice(base.length + 1)) === "context") wanted.add(path);
    }
  }
  return [...wanted].sort();
}

/**
 * What a repository's root commits for its agents besides MCP configs, from its file list and a way
 * to read one file's text. Never throws for a file: one that cannot be read, or says something that
 * is not what its client reads, is a problem, and the rest are read.
 */
export async function readAgentFiles(paths: readonly string[], read: ReadText, limits: InstructionLimits = INSTRUCTION_LIMITS): Promise<RepositoryAgentFiles> {
  const locate = listedLocator(paths);
  const problems: RepositoryAgentFiles["problems"] = [];
  let files = 0;
  let bytes = 0;
  let stopped: string | undefined;

  /** One file's text within the bounds, or nothing, with the reason said. */
  const take = async (path: string): Promise<string | undefined> => {
    if (stopped !== undefined) return undefined;
    if (files >= limits.files) {
      stopped = `stopped after ${limits.files.toLocaleString("en-US")} files; ${path} and what was left were not read`;
      return undefined;
    }
    const text = await read(path);
    if (typeof text !== "string") {
      problems.push({ file: path, reason: text.problem });
      return undefined;
    }
    const size = Buffer.byteLength(text, "utf8");
    if (size > limits.fileBytes) {
      problems.push({ file: path, reason: `is larger than ${Math.round(limits.fileBytes / (1024 * 1024))} MB` });
      return undefined;
    }
    if (bytes + size > limits.totalBytes) {
      stopped = `stopped after ${Math.round(bytes / (1024 * 1024))} MB; ${path} and what was left were not read`;
      return undefined;
    }
    files += 1;
    bytes += size;
    return text;
  };
  /** The one committed file a client opens by this name, or nothing; two names for it are a problem. */
  const one = (written: string): string | undefined => {
    const found = locate(written);
    if (found.found === "several") {
      problems.push({ file: written, reason: severalNamesReason(found.paths) });
      return undefined;
    }
    return found.found === "one" ? found.path : undefined;
  };

  // Settings: the plugins they turn on, the marketplaces they name, the hooks they run.
  const settings: SettingsFile[] = [];
  const hooks: SettingsHook[] = [];
  for (const { file: written, client } of PLUGIN_SETTINGS_FILES) {
    const file = one(written);
    if (file === undefined) continue;
    const text = await take(file);
    if (text === undefined) continue;
    const parsed = parseSettingsText(text);
    settings.push("reason" in parsed ? { file, client, reason: parsed.reason } : { file, client, value: parsed.value });
    if ("value" in parsed) {
      const found = settingsHooks(file, parsed.value);
      hooks.push(...found.hooks);
      problems.push(...found.problems);
    }
  }
  const plugins = pluginSettings(settings);
  problems.push(...plugins.problems);
  // A marketplace the two files declare differently: the CLI refuses to pin a plugin from it, since Copilot reads both.
  for (const [name, [first, second]] of plugins.conflicts) {
    problems.push({ file: second ?? first ?? "", reason: `declares the marketplace ${JSON.stringify(name)} differently from ${first}, and Copilot reads both files` });
  }

  // Whether the repository is itself a plugin or a marketplace.
  const manifests: AgentManifest[] = [];
  const manifest = async (written: string, kind: AgentManifest["kind"]) => {
    const file = one(written);
    if (file === undefined || manifests.some((entry) => entry.file === file)) return;
    const text = await take(file);
    if (text === undefined) return;
    const parsed = parseSettingsText(text);
    // A root `plugin.json` or `marketplace.json` may be some other tool's: only one shaped as the client reads it counts.
    const generic = !written.includes("/");
    if ("reason" in parsed) {
      if (!generic) problems.push({ file, reason: parsed.reason });
      return;
    }
    const value = parsed.value;
    const name = isObject(value) && typeof own(value, "name") === "string" ? (own(value, "name") as string) : undefined;
    const listed = isObject(value) && Array.isArray(own(value, "plugins")) ? (own(value, "plugins") as unknown[]).length : undefined;
    if (kind === "plugin" ? name === undefined : listed === undefined) {
      if (!generic) problems.push({ file, reason: kind === "plugin" ? "is not a plugin manifest: it has no name" : "is not a marketplace: it lists no plugins" });
      return;
    }
    manifests.push({ kind, file, ...(name !== undefined ? { name } : {}), ...(listed !== undefined ? { plugins: listed } : {}), digest: hashContent(Buffer.from(text, "utf8"), file) });
  };
  for (const written of MANIFEST_PATHS) await manifest(written, "plugin");
  for (const written of MARKETPLACE_PATHS) await manifest(written, "marketplace");

  // Instruction files at the root, then the files of each instruction folder that reach the model.
  const candidates: Array<{ file: string; kind: AgentTextFile["kind"]; name?: string }> = [];
  for (const written of INSTRUCTION_FILES) {
    const file = one(written);
    if (file !== undefined) candidates.push({ file, kind: "instructions" });
  }
  let looked = 0;
  for (const { folder, base } of INSTRUCTION_FOLDERS) {
    const prefix = `${folded(folder)}/`;
    for (const path of paths) {
      if (!folded(path).startsWith(prefix)) continue;
      looked += 1;
      if (looked > limits.entries) {
        stopped ??= `stopped after looking at ${limits.entries.toLocaleString("en-US")} entries in skill and instruction folders`;
        break;
      }
      if (pluginFileRole(path.slice(base.length + 1)) !== "context") continue;
      const kind = kindOf(folder);
      const name = nameOf(kind, path.slice(folder.length + 1));
      candidates.push({ file: path, kind, ...(name !== undefined ? { name } : {}) });
    }
  }
  candidates.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const instructions: AgentTextFile[] = [];
  for (const candidate of candidates) {
    const text = await take(candidate.file);
    if (text === undefined) continue;
    // A NUL byte is not text: an image a skill keeps beside its instructions.
    if (text.includes("\u0000")) continue;
    const found = steeringSignals(normalizedText(text), candidate.file);
    const more = found.length - limits.signalsPerFile;
    instructions.push({ ...candidate, digest: hashContent(Buffer.from(text, "utf8"), candidate.file), signals: found.slice(0, limits.signalsPerFile), ...(more > 0 ? { more } : {}) });
  }

  problems.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return {
    instructions,
    plugins: plugins.enabled,
    marketplaces: [...plugins.marketplaces.values()],
    hooks,
    manifests,
    problems,
    ...(stopped !== undefined ? { stopped } : {}),
  };
}
