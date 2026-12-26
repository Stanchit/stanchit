/**
 * Which plugins a project's committed settings turn on, and which marketplaces they name.
 *
 * Two files, both the project's own and both committed:
 * - `.claude/settings.json`, which Claude Code reads, and Copilot CLI reads too;
 * - `.github/copilot/settings.json`, which Copilot CLI and its cloud agent read.
 *
 * Never `settings.local.json`, which is not committed, and never anybody's user settings, which
 * differ from one developer to the next: the lock is the project's, the same rule as for user-level
 * MCP configs.
 *
 * Copilot reads both files and merges them, so they are read as one: a plugin enabled in either is
 * one plugin, pinned once with both files named, and a marketplace declared in either is known to
 * both. A marketplace declared differently in the two is two answers to one question, and the
 * plugins from it are not pinned until the project says which it means, as a server defined two
 * ways is not audited.
 */
import { relative, sep } from "node:path";
import { parseSettingsText, pluginSettings, PLUGIN_SETTINGS_FILES, splitPluginId, type DeclaredMarketplace, type EnabledPlugin, type SettingsFile } from "@stanchit/core/config/agent-files";
import { caseLocator, severalReason } from "../lib/case-paths";
import { readProjectFile } from "../lock/files";

/*
 * The settings files, what turns a plugin on, and how a settings file is parsed: in @stanchit/core,
 * so the control plane reading a repository finds the same plugins. Re-exported for the CLI's own
 * imports.
 */
export { PLUGIN_SETTINGS_FILES, splitPluginId, type DeclaredMarketplace, type EnabledPlugin };

export interface PluginDiscovery {
  enabled: EnabledPlugin[];
  marketplaces: Map<string, DeclaredMarketplace>;
  /** Marketplaces declared differently in two files. Their plugins are not pinned. */
  conflicts: Map<string, string[]>;
  /** Settings files that exist and could not be read. Never skipped: an unread file is an unfinished audit. */
  problems: Array<{ file: string; reason: string }>;
  /** Settings files that existed and were read. */
  filesRead: string[];
}

/** Larger than any settings file. */
const MAX_SETTINGS_BYTES = 1024 * 1024;




/**
 * A committed JSON settings file in the repository at `projectRoot`, as `file` (its path there):
 * absent, read, or present and unreadable with the reason. Devin's config is read the same way.
 *
 * Found as a client on macOS or Windows opens it, whatever its case (`lib/case-paths.ts`), and
 * named as committed (`file` in the answer); two names for it are a problem. A symbolic link that
 * leads out of the repository is not followed.
 */
export async function readSettings(
  projectRoot: string,
  written: string,
): Promise<{ present: false } | { present: true; file: string; value: unknown } | { present: true; file: string; reason: string }> {
  const found = await caseLocator()(projectRoot, written);
  if (found.found === "several") return { present: true, file: written, reason: severalReason(found.paths, projectRoot) };
  if (found.found === "none") return { present: false };
  const file = relative(projectRoot, found.path).split(sep).join("/");
  const text = await readProjectFile(found.path, projectRoot, MAX_SETTINGS_BYTES);
  if (typeof text !== "string") {
    if (text.problem === "does not exist") return { present: false };
    return { present: true, file, reason: text.problem };
  }
  const parsed = parseSettingsText(text);
  return "reason" in parsed ? { present: true, file, reason: parsed.reason } : { present: true, file, value: parsed.value };
}

export async function discoverPlugins(projectRoot: string): Promise<PluginDiscovery> {
  const read: SettingsFile[] = [];
  const filesRead: string[] = [];
  for (const { file: written, client } of PLUGIN_SETTINGS_FILES) {
    const found = await readSettings(projectRoot, written);
    if (!found.present) continue;
    if ("reason" in found) {
      read.push({ file: found.file, client, reason: found.reason });
      continue;
    }
    filesRead.push(found.file);
    read.push({ file: found.file, client, value: found.value });
  }
  return { ...pluginSettings(read), filesRead };
}
