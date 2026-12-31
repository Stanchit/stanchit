/**
 * Each client's allowlist format, written from a `PolicyInput`, and compared against a deployed copy.
 *
 * The formats were checked against each vendor's documentation on 30 November 2026, and the plugin
 * keys on 8 December 2026; the record, with links and what was not stated, is
 * `docs/policy-formats.md`. Where a format cannot express a server or a plugin exactly, it is left
 * out with a reason rather than written loosely: an allowlist entry that matches more than what was
 * approved is worse than none, because it is trusted.
 */
import { digest, stableKey, toJson } from "../lock/canonical";
import { distinctEntries, entriesFor, pluginServerName, type MarketplaceEntry, type PluginFormat, type PolicyClient, type PolicyEntry, type PolicyInput, type PolicyNote } from "./model";

/** One generated file: where it goes under the output directory, and what it holds. */
export interface PolicyFile {
  client: PolicyClient;
  /** Relative, forward slashes; fixed per client, never derived from server or plugin names. */
  path: string;
  content: string;
}

export interface PolicyOutput {
  files: PolicyFile[];
  /** Servers and plugins a particular client's format cannot name exactly. */
  notes: PolicyNote[];
}

/** A stable fingerprint of what a policy approves and refuses, for comparing exports over time. */
export function policyDigest(input: PolicyInput): string {
  return digest(toJson({ allow: input.allow, deny: input.deny, plugins: input.plugins, refusedPlugins: input.refusedPlugins }));
}

type Matcher = { serverCommand: string[] } | { serverUrl: string };

const kindOf = (entry: PolicyEntry) => (entry.plugin === undefined ? ("server" as const) : ("plugin-server" as const));

/*
 * Claude Code and Copilot read `*` in `serverUrl` as a wildcard, so a URL that contains one would
 * allow more than the approved server. Commands are compared exactly in both, with no wildcards.
 */
function settingsMatchers(entries: PolicyEntry[], client: PolicyClient, notes: PolicyNote[]): Matcher[] {
  return distinctEntries(entries).flatMap((entry): Matcher[] => {
    if (entry.command !== undefined) return [{ serverCommand: entry.command }];
    if (entry.url!.includes("*")) {
      notes.push({ subject: entry.name, kind: kindOf(entry), client, reason: "its address contains `*`, which this client reads as a wildcard" });
      return [];
    }
    return [{ serverUrl: entry.url! }];
  });
}

/** Each marketplace a family of approved plugins comes from, once, in a stable order. */
function marketplaces(input: PolicyInput, family: PluginFormat): MarketplaceEntry[] {
  const byKey = new Map<string, MarketplaceEntry>();
  for (const plugin of input.plugins) {
    if (plugin.format === family && plugin.marketplace !== undefined) byKey.set(stableKey(plugin.marketplace), plugin.marketplace);
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, entry]) => entry);
}

/** `enabledPlugins` with `false` for each refused plugin a family reads, by id. Never `true`: approving a plugin allows it, it does not install it everywhere. */
function refusals(input: PolicyInput, family: PluginFormat): Record<string, false> {
  const ids = [...new Set(input.refusedPlugins.filter((plugin) => plugin.format === family).map((plugin) => plugin.id))].sort();
  return Object.fromEntries(ids.map((id) => [id, false as const]));
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The Claude Code `PreToolUse` hook a managed-settings drop-in can carry: a command Claude Code runs
 * before every MCP tool call, which denies one the organization's policy does not allow, from a list
 * kept on the machine (`stanchit hook claude-code`). Nothing of a control plane is in the call's path.
 */
export interface ClaudeCodeHook {
  /** What Claude Code runs, as a shell command. `DEFAULT_HOOK_COMMAND` unless device management installs stanchit elsewhere. */
  command: string;
  /** Seconds Claude Code waits for it. `DEFAULT_HOOK_TIMEOUT` when not given. */
  timeout?: number;
}

/** Every MCP tool, as Claude Code names one (`mcp__<server>__<tool>`): a matcher with `.` or `*` is an unanchored regular expression. */
export const HOOK_MATCHER = "mcp__.*";
/** A global install, pinned by device management: `npx` on every tool call would be too slow. */
export const DEFAULT_HOOK_COMMAND = "stanchit hook claude-code";
/** Seconds. The hook decides well within it, and Claude Code lets the call through when a hook times out. */
export const DEFAULT_HOOK_TIMEOUT = 10;

export interface GenerateOptions {
  /** Claude Code's file carries this `PreToolUse` hook. Without it, every file is as it was before hooks existed. */
  hook?: ClaudeCodeHook;
}

/** Claude Code's `hooks` setting with one `PreToolUse` entry for every MCP tool, as the drop-in carries it. */
export function claudeCodeHooks(hook: ClaudeCodeHook): Record<string, unknown> {
  return { PreToolUse: [{ matcher: HOOK_MATCHER, hooks: [{ type: "command", command: hook.command, timeout: hook.timeout ?? DEFAULT_HOOK_TIMEOUT }] }] };
}

/**
 * Claude Code: a drop-in for `managed-settings.d/`, so an administrator's own managed settings are
 * merged with it rather than replaced. `allowManagedMcpServersOnly` stops user, project and local
 * settings from widening the server list; the denylist merges from every scope regardless.
 * `strictKnownMarketplaces` is the plugin allowlist, by marketplace source; `[]` refuses every
 * marketplace, the official one included. `disableCommandPluginSources` refuses a plugin whose
 * marketplace entry is a command, which runs again every session and cannot be pinned. With a
 * `hook`, `hooks` runs it before every MCP tool call; Claude Code keeps managed hooks whatever the
 * user, project and local settings say, `disableAllHooks` included, and adds theirs beside it.
 */
function claudeCode(input: PolicyInput, notes: PolicyNote[], hook: ClaudeCodeHook | undefined): PolicyFile {
  return {
    client: "claude-code",
    path: "claude-code/managed-settings.d/50-stanchit.json",
    content: json({
      allowManagedMcpServersOnly: true,
      allowedMcpServers: settingsMatchers(entriesFor(input.allow, "claude"), "claude-code", notes),
      deniedMcpServers: settingsMatchers(entriesFor(input.deny, "claude"), "claude-code", notes),
      strictKnownMarketplaces: marketplaces(input, "claude"),
      enabledPlugins: refusals(input, "claude"),
      disableCommandPluginSources: true,
      // Last, so a file without it is byte for byte the one written before it existed.
      ...(hook === undefined ? {} : { hooks: claudeCodeHooks(hook) }),
    }),
  };
}

/** GitHub Copilot: `copilot/managed-settings.json`, read from the organization's `.github-private` repository. It reads Claude Code's plugin keys. */
function copilot(input: PolicyInput, notes: PolicyNote[]): PolicyFile {
  return {
    client: "copilot",
    path: "copilot/managed-settings.json",
    content: json({
      allowedMcpServers: settingsMatchers(entriesFor(input.allow, "claude"), "copilot", notes),
      deniedMcpServers: settingsMatchers(entriesFor(input.deny, "claude"), "copilot", notes),
      strictKnownMarketplaces: marketplaces(input, "claude"),
      enabledPlugins: refusals(input, "claude"),
    }),
  };
}

/**
 * What stops a stdio server being named in Cursor, which compares the command and its arguments
 * joined by single spaces, with `*` as a wildcard and no escape for it.
 *
 * - A space inside an argument makes the joined string ambiguous: `["a b"]` and `["a", "b"]` read
 *   the same, so the entry would also allow the other split.
 * - A `*` cannot be written literally.
 *
 * Cursor's documentation suggests a leading `*` so that a command the shell resolves to a full
 * path still matches. That turns the entry into a suffix match: `sh -c "anything; npx -y pkg"`
 * ends the same way. So the entry is written exactly, and a client that resolves `npx` to
 * `/usr/local/bin/npx` needs the absolute form added by hand (see the generated README).
 */
function cursorCommandProblem(command: string[]): string | undefined {
  if (command.some((part) => /\s/.test(part))) return "an argument contains a space, and Cursor joins arguments with spaces, so the entry would also allow a different split";
  if (command.some((part) => part.includes("*"))) return "it contains `*`, which Cursor reads as a wildcard and cannot escape";
  return undefined;
}

/** Cursor: configured servers only. Whether Cursor loads these plugins is not documented, so none of their servers is written. */
function cursor(input: PolicyInput, notes: PolicyNote[]): PolicyFile[] {
  const dashboard: string[] = [];
  const permissions: string[] = [];
  for (const entry of distinctEntries(entriesFor(input.allow, undefined))) {
    if (entry.command !== undefined) {
      const problem = cursorCommandProblem(entry.command);
      if (problem !== undefined) {
        notes.push({ subject: entry.name, kind: "server", client: "cursor", reason: problem });
        continue;
      }
      const joined = entry.command.join(" ");
      dashboard.push(joined);
      /*
       * `server:tool`, where `server` is the joined command. How a `:` inside the command would be
       * read is not documented, so such a server goes in the dashboard list only.
       */
      if (joined.includes(":")) notes.push({ subject: entry.name, kind: "server", client: "cursor", partial: true, reason: "its command contains `:`, which `permissions.json` uses to separate server and tool; it is in the dashboard list only" });
      else permissions.push(`${joined}:*`);
    } else if (entry.url!.includes("*")) {
      notes.push({ subject: entry.name, kind: "server", client: "cursor", reason: "its address contains `*`, which Cursor reads as a wildcard" });
    } else {
      dashboard.push(entry.url!);
      notes.push({ subject: entry.name, kind: "server", client: "cursor", partial: true, reason: "a remote server can be allowed from the dashboard list only; how a URL is written in `permissions.json` is not documented" });
    }
  }
  return [
    { client: "cursor", path: "cursor/dashboard-allowlist.txt", content: dashboard.map((line) => `${line}\n`).join("") },
    { client: "cursor", path: "cursor/permissions.json", content: json({ mcpAllowlist: permissions }) },
  ];
}

/** A TOML basic string: quotes, backslashes and every control character escaped. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function tomlString(value: string): string {
  let out = '"';
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (character === '"') out += '\\"';
    else if (character === "\\") out += "\\\\";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += character;
  }
  return `${out}"`;
}

/** An `identity` table's body: one line per entry, since TOML 1.0 does not allow line breaks inside an inline table. */
function codexIdentity(entry: PolicyEntry): string {
  if (entry.command !== undefined) {
    const [executable, ...args] = entry.command;
    const rules = args.map((arg) => `{ match = "exact", value = ${tomlString(arg)} }`).join(", ");
    return `command = { executable = ${tomlString(executable!)}, args = [${rules}] }`;
  }
  return `url = ${tomlString(entry.url!)}`;
}

/**
 * Codex's rule for a marketplace source (`core-plugins/src/marketplace_policy.rs`): a git
 * repository by its clone address and, when the configuration names one, its `ref`, which must be
 * equal; a local folder by its absolute path. Codex has no rule for a file fetched from a URL.
 */
function codexMarketplaceRule(entry: MarketplaceEntry): Array<[string, string]> | string {
  switch (entry.source) {
    case "github":
      return [["source", "git"], ["url", `https://github.com/${entry.repo}.git`], ...(entry.ref !== undefined ? [["ref", entry.ref] as [string, string]] : [])];
    case "git":
      return [["source", "git"], ["url", entry.url], ...(entry.ref !== undefined ? [["ref", entry.ref] as [string, string]] : [])];
    case "file":
    case "directory":
      return [["source", "local"], ["path", entry.path]];
    case "url":
      return "Codex's marketplace rules name a git repository, a host pattern or a local folder, not a file fetched from a URL";
  }
}

/** A server that matches nothing: Codex's allowlist when no configured server is approved but a plugin's is, which an empty table would disable too. */
export const CODEX_REFUSE_UNLISTED = { name: "stanchit-refuses-unlisted-servers", url: "https://refuses-unlisted-servers.stanchit.invalid/" } as const;

/**
 * A plugin no marketplace lists, given an empty `mcp_servers` table when no approved plugin has a
 * table of its own. Codex filters a plugin's servers only once some plugin's table has
 * `mcp_servers`; without one, every plugin that loads (a bundled one, or one installed from the
 * workspace, which the marketplace rules do not cover) starts every server it brings.
 */
export const CODEX_REFUSE_UNLISTED_PLUGIN = "stanchit-refuses-unlisted-plugin-servers@stanchit";

/**
 * Codex: a fragment for `requirements.toml`.
 *
 * Configured servers go under `[mcp_servers]`. Codex enables one only when both its name and how it
 * runs match an entry, so the lock's server name is part of the policy. The structured command form
 * compares the executable, the argument count and each argument in order; every argument is an
 * `exact` rule. Codex has no denylist: anything not listed is refused. With nothing approved the
 * table is written empty, `mcp_servers = {}`: left out, Codex allows every server.
 *
 * Plugins are allowed by marketplace (`[marketplaces]`), and the servers a plugin brings by the
 * plugin's own table, `[plugins."<name>@<marketplace>".mcp_servers]`: Codex does not apply the
 * top-level list to them. Once any plugin's table has `mcp_servers`, Codex disables every server of
 * a plugin not listed, so an approved plugin with no server to name gets an empty one, and with no
 * Codex plugin approved one plugin that does not exist gets one (`CODEX_REFUSE_UNLISTED_PLUGIN`).
 * Without that, a plugin the marketplace rules do not cover, a bundled one or one installed from
 * the workspace, starts every server it brings whenever the top-level list is not empty. An empty
 * top-level table disables plugin servers too (`apply_plugin_mcp_server_requirements`), so when only
 * plugin servers are approved, the top level lists one server that matches nothing instead.
 *
 * Codex merges requirements layers table by table (`requirements_layers/stack.rs`): another layer's
 * servers, plugins and marketplace rules are added to these, and its scalar values, such as
 * `restrict_to_allowed_sources`, replace them when that layer ranks higher. An empty table is kept as
 * written. Read at Codex `rust-v0.175.0` (`e238de1b`) on 9 December 2026.
 */
function codex(input: PolicyInput, notes: PolicyNote[]): PolicyFile {
  const header = ["# MCP servers and plugin marketplaces approved in Stanchit. Merge into requirements.toml; anything not listed here is disabled.", ""];
  const tables: string[] = [];
  /*
   * One identity per name: a second table with the same key is not valid TOML, and Codex matches
   * the name as well as what runs. A name approved in several forms keeps the first, in the
   * input's order, and the rest are reported.
   */
  const named = new Set<string>();
  for (const entry of entriesFor(input.allow, undefined)) {
    // A lone surrogate is not a character TOML can hold, and written out it becomes U+FFFD, so two such names would be one key.
    if (LONE_SURROGATE.test(entry.name)) {
      notes.push({ subject: entry.name, kind: "server", client: "codex", reason: "its name holds a lone surrogate, which a TOML key cannot hold" });
      continue;
    }
    if (named.has(entry.name)) {
      notes.push({ subject: entry.name, kind: "server", client: "codex", reason: "it is approved in more than one form under this name, and Codex allows one per name; the first is listed" });
      continue;
    }
    named.add(entry.name);
    tables.push(`[mcp_servers.${tomlString(entry.name)}.identity]`, codexIdentity(entry), "");
  }

  const pluginTables: string[] = [];
  let pluginServers = 0;
  const codexPlugins = input.plugins.filter((plugin) => plugin.format === "codex");
  for (const plugin of codexPlugins) {
    if (LONE_SURROGATE.test(plugin.id)) {
      notes.push({ subject: plugin.key, kind: "plugin", client: "codex", reason: "its name holds a lone surrogate, which a TOML key cannot hold" });
      continue;
    }
    const servers = new Set<string>();
    const lines: string[] = [];
    for (const entry of input.allow.filter((candidate) => candidate.plugin === plugin.key)) {
      const name = pluginServerName(entry.name)!;
      if (LONE_SURROGATE.test(name)) {
        notes.push({ subject: entry.name, kind: "plugin-server", client: "codex", reason: "its name holds a lone surrogate, which a TOML key cannot hold" });
        continue;
      }
      if (servers.has(name)) {
        notes.push({ subject: entry.name, kind: "plugin-server", client: "codex", reason: "its plugin has another approved reading of a server with this name, and Codex allows one per name; the first is listed" });
        continue;
      }
      servers.add(name);
      lines.push(`[plugins.${tomlString(plugin.id)}.mcp_servers.${tomlString(name)}.identity]`, codexIdentity(entry), "");
    }
    pluginServers += servers.size;
    pluginTables.push(...(lines.length > 0 ? lines : [`[plugins.${tomlString(plugin.id)}]`, "mcp_servers = {}", ""]));
  }
  if (pluginTables.length === 0) pluginTables.push(`[plugins.${tomlString(CODEX_REFUSE_UNLISTED_PLUGIN)}]`, "mcp_servers = {}", "");

  const marketplaceTables = ["[marketplaces]", "restrict_to_allowed_sources = true", ""];
  const rules = new Map<string, Array<[string, string]>>();
  for (const plugin of codexPlugins) {
    const rule = codexMarketplaceRule(plugin.marketplace!);
    if (typeof rule === "string") {
      notes.push({ subject: plugin.key, kind: "plugin", client: "codex", reason: rule });
      continue;
    }
    rules.set(`st-${digest(toJson(Object.fromEntries(rule))).slice("sha256:".length, "sha256:".length + 12)}`, rule);
  }
  for (const [name, rule] of [...rules.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    marketplaceTables.push(`[marketplaces.allowed_sources.${tomlString(name)}]`, ...rule.map(([key, value]) => `${key} = ${tomlString(value)}`), "");
  }

  for (const plugin of input.refusedPlugins.filter((candidate) => candidate.format === "codex")) {
    notes.push({ subject: plugin.key, kind: "plugin", client: "codex", reason: "Codex has no setting that refuses one plugin; it is refused only if no approved plugin shares its marketplace" });
  }

  const top: string[] = [];
  if (named.size === 0) {
    if (pluginServers === 0) top.push("mcp_servers = {}", "");
    else tables.push(`[mcp_servers.${tomlString(CODEX_REFUSE_UNLISTED.name)}.identity]`, `url = ${tomlString(CODEX_REFUSE_UNLISTED.url)}`, "");
  }
  return { client: "codex", path: "codex/requirements.toml", content: `${[...header, ...top, ...tables, ...marketplaceTables, ...pluginTables].join("\n").trimEnd()}\n` };
}

/** The files for the given clients, and what each could not name. */
export function generatePolicies(input: PolicyInput, clients: readonly PolicyClient[], options: GenerateOptions = {}): PolicyOutput {
  const notes: PolicyNote[] = [];
  const files: PolicyFile[] = [];
  for (const client of clients) {
    if (client === "claude-code") files.push(claudeCode(input, notes, options.hook));
    if (client === "copilot") files.push(copilot(input, notes));
    if (client === "cursor") files.push(...cursor(input, notes));
    if (client === "codex") files.push(codex(input, notes));
  }
  return { files, notes };
}

/** What a deployed policy allows or refuses differently from the approved state. */
export interface PolicyDrift {
  /** Allowed by the deployed policy, but not approved: the dangerous direction. */
  allowsUnapproved: string[];
  /** Approved, but not allowed by the deployed policy. */
  missesApproved: string[];
  /** Refused by the approved state, but not by the deployed policy. */
  missingDenials: string[];
  /** Anything else that weakens the policy, in words. */
  problems: string[];
}

export function hasDrift(drift: PolicyDrift): boolean {
  return drift.allowsUnapproved.length + drift.missesApproved.length + drift.missingDenials.length + drift.problems.length > 0;
}

function describeMatcher(matcher: unknown): string {
  if (matcher !== null && typeof matcher === "object") {
    const record = matcher as Record<string, unknown>;
    if (Array.isArray(record["serverCommand"])) return `command: ${(record["serverCommand"] as unknown[]).map(String).join(" ")}`;
    if (typeof record["serverUrl"] === "string") return `url: ${record["serverUrl"]}`;
    if (typeof record["serverName"] === "string") return `name: ${record["serverName"]} (a label, which does not identify what runs)`;
    if (typeof record["source"] === "string") {
      const where = [record["repo"], record["url"], record["path"], record["hostPattern"], record["pathPattern"]].find((value) => typeof value === "string");
      const at = typeof record["ref"] === "string" ? ` at ${record["ref"]}` : "";
      return `marketplace: ${record["source"]}${where === undefined ? "" : ` ${String(where)}`}${at}`;
    }
  }
  return `unrecognized entry: ${JSON.stringify(matcher)}`;
}

function difference(left: unknown[], right: unknown[]): string[] {
  const keys = new Set(right.map((item) => stableKey(item)));
  return left.filter((item) => !keys.has(stableKey(item))).map(describeMatcher);
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One Codex argument rule, as Codex's `McpServerValueMatcher` reads it: `value` for exact and prefix, `expression` for regex, nothing else. */
function codexMatcher(rule: unknown, what = "an argument rule"): { match: string; value: string } | string {
  if (!isTable(rule)) return `${what} is not a table`;
  const { match, ...rest } = rule;
  const key = match === "regex" ? "expression" : "value";
  if (match !== "exact" && match !== "prefix" && match !== "regex") return `\`match\` is ${JSON.stringify(match)}, not exact, prefix or regex`;
  if (Object.keys(rest).length !== 1 || typeof rest[key] !== "string") return `a ${match} rule takes \`${key}\` and nothing else`;
  return { match, value: rest[key] };
}

type CodexIdentity = { command: string } | { executable: string; args: Array<{ match: string; value: string }> } | { url: { match: string; value: string } };

/**
 * A server's `identity` in a Codex `requirements.toml` (`protocol/src/mcp_policy.rs`): a bare
 * `command`, which matches whatever the arguments are; a structured command, whose executable,
 * argument count and each argument must match; or a URL, exactly or by a rule. A plain `url`
 * string and an exact URL rule mean the same, so they compare the same. A reason when it is none.
 */
function readCodexIdentity(entry: unknown): CodexIdentity | string {
  if (!isTable(entry) || !isTable(entry["identity"])) return "it has no `identity` table";
  const { command, url } = entry["identity"];
  if (typeof command === "string") return { command };
  if (isTable(command)) {
    const { executable, args, ...rest } = command;
    if (typeof executable !== "string" || !Array.isArray(args) || Object.keys(rest).length > 0) return "`command` takes `executable` and `args` and nothing else";
    const rules = args.map((rule) => codexMatcher(rule));
    const bad = rules.find((rule): rule is string => typeof rule === "string");
    return bad ?? { executable, args: rules as Array<{ match: string; value: string }> };
  }
  if (command !== undefined) return "`command` is neither a string nor a table";
  if (typeof url === "string") return { url: { match: "exact", value: url } };
  if (url !== undefined) {
    const rule = codexMatcher(url, "`url`");
    return typeof rule === "string" ? rule : { url: rule };
  }
  return "its `identity` has no `command` or `url`";
}

function describeCodex(name: string, identity: CodexIdentity): string {
  const rule = ({ match, value }: { match: string; value: string }) => (match === "exact" ? value : `<${match} ${value}>`);
  if ("command" in identity) return `${name}: command ${identity.command}, with any arguments`;
  if ("executable" in identity) return `${name}: command ${[identity.executable, ...identity.args.map(rule)].join(" ")}`;
  return `${name}: url ${rule(identity.url)}`;
}

/** Each server entry under an `mcp_servers` table, keyed by its name and identity together, as Codex matches it. */
function codexEntries(table: unknown, label: (name: string) => string, problems?: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, entry] of Object.entries(isTable(table) ? table : {})) {
    const identity = readCodexIdentity(entry);
    if (typeof identity === "string") {
      problems?.push(`${label(name)}: not an entry Codex can read (${identity})`);
      continue;
    }
    out.set(stableKey({ name: label(name), identity }), describeCodex(label(name), identity));
  }
  return out;
}

/** The servers listed under each plugin's table, labelled `<plugin> › <server>`, and whether any plugin lists `mcp_servers` at all. */
function codexPluginEntries(plugins: unknown, problems?: string[]): { entries: Map<string, string>; filtered: boolean } {
  const entries = new Map<string, string>();
  let filtered = false;
  for (const [id, plugin] of Object.entries(isTable(plugins) ? plugins : {})) {
    if (!isTable(plugin) || plugin["mcp_servers"] === undefined) continue;
    if (!isTable(plugin["mcp_servers"])) {
      problems?.push(`plugin ${id}: \`mcp_servers\` is not a table, so Codex cannot read it as an allowlist`);
      continue;
    }
    filtered = true;
    for (const [key, text] of codexEntries(plugin["mcp_servers"], (name) => `plugin ${id} › ${name}`, problems)) entries.set(key, text);
  }
  return { entries, filtered };
}

/** Codex's marketplace rules by what they allow, whatever each rule is named. */
function codexRules(marketplaces: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const sources = isTable(marketplaces) ? marketplaces["allowed_sources"] : undefined;
  for (const rule of Object.values(isTable(sources) ? sources : {})) {
    if (!isTable(rule)) continue;
    const where = [rule["url"], rule["host_pattern"], rule["path"]].find((value) => typeof value === "string");
    const text = `marketplace: ${String(rule["source"])}${where === undefined ? "" : ` ${String(where)}`}${typeof rule["ref"] === "string" ? ` at ${rule["ref"]}` : ""}`;
    out.set(stableKey(rule), text);
  }
  return out;
}

/**
 * Compare a deployed Codex `requirements.toml` with the one the approved state would generate,
 * both already parsed from TOML (core reads no TOML itself).
 *
 * Codex enables a server only when an entry under `[mcp_servers]` has its name and an identity it
 * matches, so an entry is its name and its identity together. A rule broader than `exact`
 * (`prefix`, `regex`, a bare command) is never what the export writes, so it is reported as
 * allowing what is not approved. Codex has no denylist. The marketplace rules are compared by what
 * each allows, not by its name, and each plugin's servers as the top-level list is. Only
 * `mcp_servers`, `marketplaces` and `plugins` are read, so the file may hold other requirements.
 */
export function compareCodexRequirements(expected: unknown, deployed: unknown): PolicyDrift {
  const drift: PolicyDrift = { allowsUnapproved: [], missesApproved: [], missingDenials: [], problems: [] };
  const servers = isTable(deployed) ? deployed["mcp_servers"] : undefined;
  if (servers === undefined) drift.problems.push("`mcp_servers` is not set, so Codex allows every MCP server");
  else if (!isTable(servers)) drift.problems.push("`mcp_servers` is not a table, so Codex cannot read it as an allowlist");

  const want = codexEntries(isTable(expected) ? expected["mcp_servers"] : undefined, (name) => name);
  const have = codexEntries(servers, (name) => name, drift.problems);

  const expectedMarketplaces = isTable(expected) ? expected["marketplaces"] : undefined;
  const deployedMarketplaces = isTable(deployed) ? deployed["marketplaces"] : undefined;
  if (isTable(expectedMarketplaces) && expectedMarketplaces["restrict_to_allowed_sources"] === true) {
    if (!isTable(deployedMarketplaces) || deployedMarketplaces["restrict_to_allowed_sources"] !== true) {
      drift.problems.push("`marketplaces.restrict_to_allowed_sources` is not true, so Codex installs plugins from any marketplace");
    }
  }
  for (const [key, text] of codexRules(expectedMarketplaces)) want.set(key, text);
  for (const [key, text] of codexRules(deployedMarketplaces)) have.set(key, text);

  const wantPlugins = codexPluginEntries(isTable(expected) ? expected["plugins"] : undefined);
  const havePlugins = codexPluginEntries(isTable(deployed) ? deployed["plugins"] : undefined, drift.problems);
  if (wantPlugins.filtered && !havePlugins.filtered) drift.problems.push("no plugin lists `mcp_servers`, so Codex allows every server every plugin brings");
  for (const [key, text] of wantPlugins.entries) want.set(key, text);
  for (const [key, text] of havePlugins.entries) have.set(key, text);

  drift.allowsUnapproved = [...have].filter(([key]) => !want.has(key)).map(([, text]) => text);
  drift.missesApproved = [...want].filter(([key]) => !have.has(key)).map(([, text]) => text);
  return drift;
}

/**
 * Compare a deployed policy file with what the approved state would generate.
 *
 * Supports the JSON formats: Claude Code and Copilot settings, and Cursor's `permissions.json`.
 * Only the MCP and plugin keys are read, so a deployed file may carry other settings. Codex's TOML
 * is compared by `compareCodexRequirements`, from parsed TOML; Cursor's dashboard list is not
 * compared.
 */
export function comparePolicy(client: PolicyClient, expectedContent: string, deployedContent: string): PolicyDrift {
  const drift: PolicyDrift = { allowsUnapproved: [], missesApproved: [], missingDenials: [], problems: [] };
  let deployed: unknown;
  try {
    deployed = JSON.parse(deployedContent);
  } catch {
    drift.problems.push("the deployed file is not valid JSON, and a client that cannot read it may ignore it or refuse everything");
    return drift;
  }
  if (deployed === null || typeof deployed !== "object" || Array.isArray(deployed)) {
    drift.problems.push("the deployed file is not a JSON object");
    return drift;
  }
  const expected = JSON.parse(expectedContent) as Record<string, unknown>;
  const actual = deployed as Record<string, unknown>;

  /*
   * A key that is there but is not a list is not an allowlist a client can read: one ignores it and
   * allows every server. Read as empty, it compared equal to a lock that approves nothing.
   */
  for (const key of client === "cursor" ? ["mcpAllowlist"] : ["allowedMcpServers", "deniedMcpServers", "strictKnownMarketplaces"]) {
    if (key in actual && !Array.isArray(actual[key])) drift.problems.push(`\`${key}\` is not a list, so a client may ignore it`);
  }

  if (client === "cursor") {
    if (!("mcpAllowlist" in actual)) drift.problems.push("`mcpAllowlist` is not set, so the file restricts no MCP server");
    const want = listOf(expected["mcpAllowlist"]);
    const have = listOf(actual["mcpAllowlist"]);
    const describe = (entries: unknown[], against: unknown[]) => {
      const keys = new Set(against.map(String));
      return entries.filter((entry) => !keys.has(String(entry))).map((entry) => `pattern: ${String(entry)}`);
    };
    drift.allowsUnapproved = describe(have, want);
    drift.missesApproved = describe(want, have);
    return drift;
  }

  if (!("allowedMcpServers" in actual)) {
    drift.problems.push("`allowedMcpServers` is not set, so every server is allowed");
  }
  drift.allowsUnapproved = difference(listOf(actual["allowedMcpServers"]), listOf(expected["allowedMcpServers"]));
  drift.missesApproved = difference(listOf(expected["allowedMcpServers"]), listOf(actual["allowedMcpServers"]));
  drift.missingDenials = difference(listOf(expected["deniedMcpServers"]), listOf(actual["deniedMcpServers"]));
  if (client === "claude-code" && actual["allowManagedMcpServersOnly"] !== true) {
    drift.problems.push("`allowManagedMcpServersOnly` is not `true`, so user and project settings can widen the allowlist");
  }

  // Claude Code also reads the allowlist under its alias, and the canonical key wins when both are set.
  const marketplaceKey = "strictKnownMarketplaces" in actual || client !== "claude-code" || !("allowedMarketplaces" in actual) ? "strictKnownMarketplaces" : "allowedMarketplaces";
  if (!(marketplaceKey in actual)) {
    drift.problems.push("`strictKnownMarketplaces` is not set, so plugins may come from any marketplace");
  } else if (marketplaceKey === "allowedMarketplaces" && !Array.isArray(actual[marketplaceKey])) {
    drift.problems.push("`allowedMarketplaces` is not a list, so a client may ignore it");
  }
  drift.allowsUnapproved.push(...difference(listOf(actual[marketplaceKey]), listOf(expected["strictKnownMarketplaces"])));
  drift.missesApproved.push(...difference(listOf(expected["strictKnownMarketplaces"]), listOf(actual[marketplaceKey])));

  /*
   * A refusal is `false` under the plugin's id. A `true` the deployed file adds is not compared: it
   * installs a plugin, but only from a marketplace the allowlist admits, which is compared above.
   */
  const refused = isTable(expected["enabledPlugins"]) ? expected["enabledPlugins"] : {};
  const enabled = actual["enabledPlugins"];
  if (enabled !== undefined && !isTable(enabled)) drift.problems.push("`enabledPlugins` is not an object, so a client may ignore it");
  for (const id of Object.keys(refused)) {
    if (!isTable(enabled) || enabled[id] !== false) drift.missingDenials.push(`plugin: ${id}`);
  }
  if (client === "claude-code" && expected["disableCommandPluginSources"] === true && actual["disableCommandPluginSources"] !== true) {
    drift.problems.push("`disableCommandPluginSources` is not `true`, so a plugin whose marketplace entry is a command, which nothing can pin, still installs");
  }
  if (client === "claude-code") drift.problems.push(...missingHooks(expected["hooks"], actual["hooks"]));
  return drift;
}

/**
 * Each `PreToolUse` command the expected file runs that the deployed one does not, under the same
 * matcher. Only what the expected file has is looked for, so a file exported without a hook compares
 * as it did, and a deployed file may run hooks of its own beside it. A different `timeout` is still
 * the hook.
 */
function missingHooks(expected: unknown, deployed: unknown): string[] {
  const handlers = (hooks: unknown): Array<{ matcher: unknown; type: unknown; command: unknown }> =>
    listOf(isTable(hooks) ? hooks["PreToolUse"] : undefined).flatMap((group) =>
      isTable(group) ? listOf(group["hooks"]).flatMap((handler) => (isTable(handler) ? [{ matcher: group["matcher"], type: handler["type"], command: handler["command"] }] : [])) : [],
    );
  const have = new Set(handlers(deployed).map((handler) => stableKey(handler)));
  return handlers(expected)
    .filter((handler) => !have.has(stableKey(handler)))
    .map((handler) => `the \`PreToolUse\` hook \`${String(handler.command)}\` for \`${String(handler.matcher)}\` is not set, so MCP tool calls are not checked on the machine`);
}
