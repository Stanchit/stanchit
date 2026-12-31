# Client policy formats

`stanchit policy export` writes MCP allowlists, and plugin marketplace allowlists, in each
client's own format. This page records what each format is, where it was read, and what was not
documented, so a change on a vendor's side can be checked against it. The MCP keys were read on
**30 November 2026**, the plugin keys on **8 December 2026**, and the open questions about both
again on **9 December 2026**, from the vendors' docs and, where the client is open source, its
code at the commit named. Recheck a client's page before relying on a detail marked "not
documented".

A policy names servers by how they start (command and arguments) or where they are reached (URL).
No client compares a tool's definition, so a server that changes a tool under the same name still
starts. `stanchit check` in CI is what catches that. On a developer's machine, a stdio server
started through `stanchit run --enforce`, which `policy export --wrap --enforce` requires, is
refused when it differs from `mcp.lock`, and a tool it changes is withheld from the client; a
remote server is not filtered (see the README). With the control plane, Claude Code's file can also
carry the runtime hook (`policy export --hook`, below), which denies an MCP tool call the
organization's policy does not allow, by server and tool, from a list kept on the machine.

## Rules that apply to every format

| Rule | Why |
|---|---|
| A server whose command or URL holds `REDACTED` is left out | The lock replaced a credential, so the value a client compares is unknown. A wildcard in its place would allow any value |
| A server whose command, arguments or URL hold a line break or other control character is left out (0.19.0) | No real command or address holds one, and no client can match it. Cursor's dashboard list is one entry per line, so a line break would become a second entry of the lock's choosing |
| A server whose command or URL holds a variable (`${VAR}`, `$VAR`) is left out | Claude Code expands variables on both sides from different environments, and Copilot refuses a server whose command still holds one. An entry with a variable means something different on each machine |
| `serverName` is never used | Every client that has it documents it as a label, not a security control |
| Two servers started the same way become one entry | The client compares the command, not the name |
| A version left to the registry is reported, not refused | `npx -y pkg` allows every future release of `pkg`. `--strict` fails on it |
| A plugin is allowed by the marketplace it comes from, written as the repository declares it | No client keeps an allowlist of plugins. An entry that differs from the developer's declared source in `ref` or `path` would refuse the marketplace |
| A marketplace whose `ref` is not a full commit, and a plugin source that is not a commit or an exact version, is reported, not refused | It can change with nothing in the repository changing. `--strict` fails on it |
| A marketplace in the repository, or declared inline in the settings, is left out | An allowlist names a local marketplace by its absolute path, which differs per checkout |
| A plugin is never force-enabled | Approving a plugin allows it; `enabledPlugins: true` would install it on every machine |
| A server a plugin brings is allowed only with its plugin, and by the same rules as any server | Claude Code and Copilot check every server a plugin adds against the managed allowlist. One that runs a file in the plugin names `${CLAUDE_PLUGIN_ROOT}`, a different folder on every machine, so it is left out |

## Claude Code

Source: <https://code.claude.com/docs/en/managed-mcp>, <https://code.claude.com/docs/en/managed-settings>.

- **File:** `managed-settings.json`, or a drop-in in `managed-settings.d/` beside it. Drop-ins merge
  after the main file in alphabetical order; lists are combined and single values replaced.
  Stanchit writes `managed-settings.d/50-stanchit.json`, so it never replaces an administrator's
  own settings.
- **Paths:** `/Library/Application Support/ClaudeCode/` (macOS), `/etc/claude-code/` (Linux, WSL),
  `C:\Program Files\ClaudeCode\` (Windows). MDM alternatives: the `com.anthropic.claudecode`
  preferences domain, and `HKLM\SOFTWARE\Policies\ClaudeCode` value `Settings`.
- **Keys:** `allowedMcpServers` and `deniedMcpServers`, arrays of objects with exactly one of
  `serverCommand` (array: command, then each argument), `serverUrl`, `serverName`.
  `allowManagedMcpServersOnly: true` ignores allowlists from user, project and local settings;
  it is read from every administrator source from v2.1.273.
- **Matching:**
  - Commands match exactly, every argument in order.
  - `env` is not compared.
  - Whether `cwd` is compared is not documented.
  - URLs allow `*` wildcards, so Stanchit leaves out a URL that contains a literal `*`.
  - With no port, a URL matches only the scheme's default port.
  - Once the allowlist has a `serverCommand` entry, every stdio server must match one; the same
    holds for `serverUrl` and remote servers.
- **Semantics:** an unset allowlist allows everything; `[]` allows nothing; the denylist always
  wins and merges from every scope.
- **Plugin servers:** checked too: "Claude Code also checks every server a user, a plugin, or
  claude.ai adds".
  - Not documented (docs and changelog, read 9 December 2026): whether `${CLAUDE_PLUGIN_ROOT}` is
    substituted before the check, and whether a `serverName` entry matches a plugin server's
    registered name, `plugin:<plugin>:<server>`.
  - Neither changes the export. `${CLAUDE_PLUGIN_ROOT}` is the folder of one installed version,
    `cache/<marketplace>/<plugin>/<version>/` under the user's Claude directory
    (<https://code.claude.com/docs/en/plugins/loading.md>), so no entry names it on every machine.
    `allowedMcpServers` takes a `serverName` only as letters, digits, `-` and `_`, so a `plugin:`
    name can't be written there, and Stanchit writes no `serverName` anyway.

**Plugins** (source: <https://code.claude.com/docs/en/plugins/org.md>, read 8 December 2026):

- **`strictKnownMarketplaces`** (alias `allowedMarketplaces` from v2.1.232): an allowlist of
  marketplace sources. `github` and `git` entries match `repo` or `url`, `ref` and `path`
  exactly, "or be absent on both sides"; `url` entries by `url`; `file` and `directory` by an
  absolute `path`. `[]` refuses every source, the official marketplace included. It "doesn't ...
  restrict entries inside an allowed marketplace". Drop-ins combine the lists.
- **`enabledPlugins`:** `true` force-enables, `false` "blocks at every scope and hides the
  plugin". Stanchit writes `false` for a refused plugin and never `true`.
- **`disableCommandPluginSources`:** "Blocks plugins with a `command` source from installing,
  updating, or loading".
- **Not written:** `extraKnownMarketplaces`, `blockedMarketplaces`, `disableSideloadFlags`
  (`--plugin-dir` gets round the allowlist without it), and `{ "source": "skills-dir" }`, without
  which plugins kept in a skills folder stop loading under any allowlist.
- **Server-managed settings win:** "If server-managed settings deliver even one unrelated policy
  key, Claude Code ignores the plugin keys in an MDM policy or managed settings file". An
  organization on server-managed settings pastes the keys there.

**The runtime hook** (`policy export --hook`; source: <https://code.claude.com/docs/en/hooks>, and
`McpServerProvenance` in <https://code.claude.com/docs/en/agent-sdk/typescript>, read 31 December
2026):

- **What is written:** `hooks.PreToolUse`, a list of matcher groups, each `{ "matcher", "hooks": [
  { "type": "command", "command", "timeout" } ] }`. Stanchit adds one group, after every other key
  of the file: matcher `mcp__.*`, command `stanchit hook claude-code` (`--hook-command` changes it),
  timeout `10`. Without `--hook` the file is byte for byte what it was.
- **Matcher:** a value of only letters, digits, `_`, `-`, spaces, `,` and `|` is an exact string;
  anything else is "a JavaScript regular expression, unanchored". MCP tools are named
  `mcp__<server>__<tool>`, and a plugin's server's `mcp__plugin_<plugin>_<server>__<tool>`, so
  `mcp__.*` matches every MCP tool and nothing else.
- **`timeout`:** "Seconds before canceling". The default for a command hook is 600 seconds. "On
  `PreToolUse`, a timed-out `command` ... hook doesn't block the tool call"; the hook decides within
  3 seconds of its own, so a slow disk ends in its "can't decide" setting, not in Claude Code's.
- **Input**, JSON on stdin: `tool_name`, `tool_input`, `tool_use_id`, and the common fields, `cwd`
  among them. For an MCP tool, from v2.1.274, `mcp_server`: the server's `name` and the `source` of
  its definition, `user`, `project` (a `.mcp.json`), `local`, `plugin`, `claudeai`, `managed`,
  `enterprise`, `dynamic`, `agent` or `sdk`, an open set. The hook uses `tool_name`, `cwd` and
  `mcp_server`, and keeps nothing of `tool_input`. `CLAUDE_PROJECT_DIR` in its environment is "the directory the
  session started in", which it prefers to `cwd`.
- **Output:** exit 0 with `{"hookSpecificOutput": {"hookEventName": "PreToolUse",
  "permissionDecision": "deny", "permissionDecisionReason": "..."}}` prevents the call, and the
  reason is "shown to Claude". Exit 0 with nothing on stdout: "the tool call continues through the
  normal permission flow ... staying silent doesn't approve it". `"allow"` "skips the permission
  prompt", so Stanchit never writes it. Stdout is read as a decision only when it is one JSON object
  and nothing else.
- **Exit codes:** 2 blocks, with stderr as the reason. Any other code, a hook that cannot start and
  invalid JSON are non-blocking errors: the call proceeds, unless the hook sets `onFailure:
  "block"` (v2.1.295). The hook exits 0 on every decision, and 1 when it is started for a client it
  does not know. "On Windows without Git Bash, a shell-form `PreToolUse` ... command hook that fails
  with `onFailure` unset can instead block the action": add `"onFailure": "continue"` to the entry
  there by hand. Stanchit does not write it, since how a version before 2.1.295 reads a field it
  does not know is not documented.
- **Managed hooks stay:** "user, project, and local settings add their own hooks without removing
  managed ones, and the `disableAllHooks` setting can't disable managed hooks from outside managed
  settings". `allowManagedHooksOnly`, which blocks every hook but managed ones, is not written.
- **Server-managed settings:** as for the plugin keys, a managed settings file is one of the managed
  sources Claude Code applies only when server-managed settings and an MDM policy supply none; an
  organization on server-managed settings pastes `hooks` there.
- **`policy check --hook`** fails a deployed file with no `PreToolUse` handler of the same matcher,
  type and command. A different `timeout`, and hooks of the organization's own beside it, pass.

## GitHub Copilot (Copilot app, Copilot CLI, VS Code)

Source:
- <https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-mcp-usage/configure-enterprise-allowlist>
- <https://github.blog/changelog/2026-08-06-mcp-allowlists-in-enterprise-managed-settings>
- <https://code.visualstudio.com/docs/enterprise/ai-settings>

- **File:** `copilot/managed-settings.json`, on the default branch of the `.github-private`
  repository your enterprise reads Copilot settings from (one organization in the enterprise owns
  it), or delivered by MDM.
- **Keys:** `allowedMcpServers` and `deniedMcpServers`, each entry with exactly one of `serverUrl`
  (wildcards allowed), `serverCommand` (exact, no wildcards), `serverName`.
- **Evaluation order:**
  1. Built-in servers, such as the GitHub MCP server, are always allowed.
  2. A denylist match is refused.
  3. With an allowlist set, a server that matches no entry is refused.
  4. A server whose command or URL holds an unresolved variable is refused.
- **Other behaviour:**
  - A malformed policy is treated as an empty allowlist.
  - With several layers, a server must pass every layer that defines one.
  - VS Code checks commands and URLs again after variable resolution.
- **Not generated:** VS Code's device policies `ChatAllowedMcpServers` and `ChatDeniedMcpServers`.
  Their value format is not documented. The Copilot file above is enforced in VS Code too, and
  where both are set, the enterprise-managed setting wins.

**Plugins** (sources:
<https://docs.github.com/en/copilot/reference/enterprise-administrators/enterprise-managed-settings>,
<https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-enterprise/use-managed-settings/manage-plugin-marketplaces-and-plugins>,
read 8 December 2026):

- The same `strictKnownMarketplaces` and `enabledPlugins` as Claude Code, in the same file. They
  apply in Copilot CLI, VS Code, the Copilot app and the cloud agent on GitHub Actions, not in the
  cloud agent's sandbox.
- "Plugin-provided servers must satisfy those rules too": a plugin's server is checked against
  `allowedMcpServers`.
- **`ref`, in VS Code:** compared exactly. An entry and a marketplace match by an identity that
  ends in `#<ref>` when there is one, so an entry with a `ref` matches only that ref, and one
  without matches only a marketplace registered without one. A `github` or `git` entry that names
  a `path` never matches, since VS Code can't register a marketplace in a subfolder. Source:
  `src/vs/workbench/contrib/chat/common/plugins/strictKnownMarketplaces.ts` and
  `marketplaceReference.ts`, microsoft/vscode at `fcd69c2b`, read 9 December 2026. Whether Copilot
  CLI compares `ref` is not documented.
- **VS Code reads the list from Copilot's managed settings only.** The `ChatStrictMarketplaces`
  device policy and the `chat.plugins.strictMarketplaces` setting were removed in microsoft/vscode
  `dfc8718c` (15 October 2026), though VS Code's AI settings page still names the policy. Delivered
  by native MDM, the key is `strictKnownMarketplaces` and its value the JSON array as one string.
  A value that isn't an array is read as no restriction. VS Code applies the list to installing a
  plugin: one installed before keeps loading, so refuse it by name in `enabledPlugins`.
- **Several sources:** the Copilot runtime's schema, as vendored in microsoft/vscode at
  `fcd69c2b`, intersects `strictKnownMarketplaces` and `allowedMcpServers` across sources, and
  merges `enabledPlugins` and `deniedMcpServers` deny-wins.
- **`allowManagedMcpServersOnly`** (Copilot CLI, by MDM): eligible servers are the managed
  allowlist, "servers from managed or force-enabled plugins, and any fixed managed-MCP deployment".
  Whether a force-enabled plugin's server must also match `allowedMcpServers` is not stated.
  Stanchit never force-enables a plugin, and doesn't write this key in the Copilot file.
- **Organization level:** not documented. The plugin keys are documented for enterprise-managed
  settings, kept in a `.github-private` repository owned by an organization the enterprise
  designates, and for enterprise-team files. Organization settings are named only as a source that
  can replace an overridable `strictPluginOnlyCustomization`.
- **Not covered by `allowedMcpServers`:** MCP servers defined in a repository's custom agent
  profiles.

## Cursor (Enterprise)

Source: <https://cursor.com/docs/enterprise/model-and-integration-management>.

- **Dashboard:** MCP Configuration, MCP Allowlist, takes command strings and URLs. Stanchit
  writes these one per line in `cursor/dashboard-allowlist.txt`.
- **File:** `~/.cursor/permissions.json`, distributed by MDM, with `mcpAllowlist` as an array of
  `server:tool` strings. Stanchit writes `<command string>:*`. The dashboard takes precedence over
  the file, and they do not merge.
- **Matching:**
  - A stdio server matches "the `command` value and all `args` values joined with spaces".
  - `*` matches any sequence of characters, and there is no escape for it.
- **What Stanchit does differently from Cursor's own examples:**
  - Cursor's docs suggest a leading `*`, because a shell may resolve `npx` to a full path.
    Stanchit writes entries exactly instead. A leading `*` makes an entry a suffix match, and
    `sh -c "anything; npx -y pkg"` ends the same way. Where Cursor resolves the full path, add that
    form by hand.
  - A server with a space inside an argument is left out, because `["a b"]` and `["a", "b"]` join to
    the same string. So is any `*`.
- **Not documented:**
  - How a URL, which contains `:`, is written in `permissions.json`. Remote servers and commands
    containing `:` go in the dashboard list only.
  - A full example of `permissions.json`.

## Codex

Source: <https://learn.chatgpt.com/docs/enterprise/managed-configuration.md>.

- **File:** `requirements.toml`, edited in the Admin Console (Agent security, Edit as TOML) or at
  `/etc/codex/requirements.toml`.
- **Format:** `[mcp_servers.<name>.identity]`, with either `url = "..."` or
  `command = { executable = "...", args = [{ match = "exact", value = "..." }, ...] }`. The executable,
  the argument count and each argument in order must match. Argument rules can be `exact`,
  `prefix` or `regex`; Stanchit writes `exact` only.
- **Matching:** Codex enables a server only when both its name and its identity match, so the
  server must be named in the user's Codex config as it is in `mcp.lock`.
  - There is no denylist: anything not listed is disabled.
  - An empty `mcp_servers` table disables every server.
  - `cwd` and `env` are not inspected.
- **Written on one line per entry:** TOML 1.0 does not allow line breaks inside an inline table.
  The documentation's own example spans lines, which needs a TOML 1.1 parser.
- **Compared by `policy check`** (from 0.21.0), both copies read as TOML: each server's name
  with its identity, so a deployed file laid out differently from the export still matches, and a
  `prefix` or `regex` rule, or a bare `command`, is reported as allowing more than the lock
  approves. An entry Codex cannot read (a regex rule with `value`, a matcher with extra keys) is
  reported too. Other requirements in the file are not compared.
- **Nothing approved:** written as `mcp_servers = {}` (from 0.24.0). Before, the export wrote no
  table at all, which Codex reads as allowing every server.

**Plugins** (sources: <https://learn.chatgpt.com/docs/enterprise/managed-configuration.md>, and
Codex's source at commit `04710249`, read 8 December 2026):

- **Marketplaces:** `[marketplaces] restrict_to_allowed_sources = true`, and one
  `[marketplaces.allowed_sources.<rule>]` per approved marketplace: `source = "git"` with `url` and,
  when the configuration names one, a `ref` that must be equal; or `source = "local"` with an
  absolute `path`. Codex has no rule for a marketplace file fetched from a URL, and drops a
  repository's own `.agents/plugins/marketplace.json` while sources are restricted. Rule names are
  `st-` and a hash of the rule.
- **Plugin servers:** the top-level `mcp_servers` does not apply to them, but an empty top-level
  table disables them too (`apply_plugin_mcp_server_requirements` in `core/src/config/mod.rs`).
  Each approved plugin's servers are listed under
  `[plugins."<name>@<marketplace>".mcp_servers.<server>.identity]`, by the server's own name. Once
  any plugin's table has `mcp_servers`, Codex disables every server of a plugin not listed, so an
  approved plugin with no server to name gets `mcp_servers = {}`. When only plugin servers are
  approved, the top level lists one server that matches nothing, at an `.invalid` address, instead
  of an empty table.
- **With no Codex plugin approved** (from 0.26.0), a plugin that doesn't exist,
  `stanchit-refuses-unlisted-plugin-servers@stanchit`, gets `mcp_servers = {}`, which turns the
  filter on for every plugin. Before, no plugin table was written, so whenever the top-level list
  wasn't empty, a plugin the marketplace rules don't cover (a bundled one, or one installed from
  the workspace) started every server it brings (`filter_plugin_mcp_servers_by_requirements`).
- **No setting refuses one plugin**, so a refused plugin is named in a note.
- **A plugin's own source isn't checked.** The rules apply to the marketplace's configured source
  (`validate_install` in `core-plugins/src/marketplace_policy.rs`).
  `materialize_marketplace_plugin_source` (`core-plugins/src/loader.rs`) fetches a plugin's own
  `url` or `git-subdir` repository, or its npm package, without reference to them.
- **Layers** (`config/src/requirements_layers/stack.rs`, `config/src/merge.rs`,
  `config/src/loader/managed_requirements.rs`; managed configuration, "Locations and precedence"):
  from lowest to highest, the system `requirements.toml`, the Admin Console's requirements, legacy
  `managed_config.toml` fields, then macOS MDM. Tables merge by key, and a higher layer's single
  values replace a lower one's. So `mcp_servers`, `plugins` and `marketplaces.allowed_sources` from
  every layer add up, and the highest layer that sets `restrict_to_allowed_sources` decides it.
- **An empty table survives the merge.** An absent key is inserted as written, `{}` included, and
  the allowlist applies whenever `mcp_servers` is set (`constrain_mcp_servers` checks
  `is_none()`, not emptiness). The docs say so too: "If `mcp_servers` is present but empty, the
  local client disables all MCP servers." The one emptiness check, `PluginMcpRequirements::is_empty`,
  only decides whether a requirements file holds anything at all, and Stanchit's file always
  holds `[marketplaces]`. Merged with another layer that lists servers, though, an empty table adds
  nothing to that list.
- **IDE extension:** reads the same requirements. "Local requirements constrain runtime behavior
  when a user starts a supported local run in the ChatGPT desktop app, Codex CLI, or IDE
  extension" (<https://learn.chatgpt.com/docs/enterprise/admin-setup.md>), and "The CLI and IDE
  extension share the same configuration layers"
  (<https://learn.chatgpt.com/docs/config-file/config-basic.md>). Plugins aren't available in it.
- **Code read:** Codex `rust-v0.175.0` (`e238de1b`) and `main` at `a5a21d45`, 9 December 2026; the
  behaviour cited is the same in both.

## Not covered

| Client | Why |
|---|---|
| Gemini CLI | Its central allowlist is a preview that covers remote servers only |
| Devin Desktop (formerly Windsurf), Devin CLI | Team MCP allowlists exist, but the format was not checked. Plugins: see [Devin plugins](#devin-plugins) |
| Claude Desktop | Allowlists extensions, not MCP servers by command |
| Zed, Continue | No central MCP control found |
| Roo Code, Kiro, Amazon Q Developer, Cline | Their MCP configs are read (from 0.21.0), but no policy is written for them, and this page has not recorded whether each has a central MCP allowlist |
| Antigravity | Its MCP configs are read (from 0.26.0), but no policy is written for it. Its MCP allowlist is a Gemini Enterprise setting in the Google Cloud console, not a file to deploy, and what an entry matches is not documented. Plugins can be turned off, not allowlisted. See [Antigravity](#antigravity) |

## Devin plugins

Not covered: `policy export` names every Devin plugin, and each server it brings, as left out.
Read on 9 December 2026:

- **Where the policy lives:** `forbiddenPlugins`, `requiredPlugins` and `optionalPlugins` in a
  manifest per enterprise, organization and person, kept in Devin's web app (Customize, Edit
  manifest), with no file to deploy
  (<https://docs.devin.ai/product-guides/plugins.md>).
- **An unreadable manifest fails open:** "When a managed manifest can't be fetched at session
  start, that level fails **open**: nothing from it is installed and its forbids aren't enforced
  for that session" (<https://docs.devin.ai/cli/extensibility/plugins/overview.md>).
- **Not documented:**
  - whether the team MCP allowlist covers a plugin's servers. The CLI's page says a server "you've
    configured" can be blocked by it (<https://docs.devin.ai/cli/extensibility/mcp/configuration.md>),
    and says nothing of a plugin's;
  - what a `sha` in an `optionalPlugins` entry allows. A `sha` pins what an entry installs, and a
    forbid matches a plugin by where it is installed from, but no page says whether a pinned
    carve-out still allows the plugin at another commit.
- **The docs disagree on `.devin/config.json`.** The plugin pages read `requiredPlugins`,
  `optionalPlugins` and `forbiddenPlugins` from it. The configuration pages say only
  `permissions`, `read_config_from` and `hooks` are available there
  (<https://docs.devin.ai/cli/reference/configuration/config-file.md>,
  <https://docs.devin.ai/cli/reference/configuration/global-vs-local.md>), and a third lists
  `mcpServers` as well (<https://docs.devin.ai/cli/extensibility/configuration.md>).

## Antigravity

Not covered: no file `policy export` could write restricts Antigravity's MCP servers. Read on
9 December 2026, from Google's documentation and Antigravity's changelogs; Antigravity CLI's source
is not public.

- **Where the allowlist lives:** in the Google Cloud console, under Gemini Enterprise's AI
  developer tools settings: an **MCP servers** setting, and **Allowed server configuration**, where
  "Administrators define the allowlist as a JSON object with configurations for local and remote
  MCP servers"
  (<https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools-settings>, last updated
  8 December 2026). It reaches developers signed in with a Gemini Enterprise account; a personal
  Google Account has "No organization admin controls"
  (<https://antigravity.google/docs/workspace/>).
  `mcp_allowlist` (Antigravity CLI's changelog, 1.5.24) and `mcpAllowlist` (its ACP server's,
  1.0.0) are names from changelogs; no page documents a key by either name.
- **The file an administrator deploys has no MCP key.** `admin_settings.json`, delivered by MDM to
  `/Library/Application Support/Antigravity/` (macOS), `/etc/antigravity/` (Linux) or
  `%ProgramData%\Antigravity\` (Windows), is documented with `gateway`, `caCertPath`, `models` and
  `pluginControls`
  (<https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/deploy-enterprise-gateway>,
  last updated 8 December 2026, and the settings page above). The Antigravity app's 2.33.0 release
  (17 November 2026) says the file can also "lock sign-in and project settings, enforce permission
  ceilings, disable remote control, and restrict plugins or marketplace access"
  (<https://antigravity.google/docs/changelog/>). An MCP allowlist is not among them. Google sends
  the deployments the console's policies don't reach (Agent Platform pay-as-you-go, Enterprise
  Gateway mode, other device-managed ones) to this file for plugin controls, and documents no MCP
  allowlist for them.
- **An entry:** `{ "mcpServers": { "local_servers": [...], "remote_servers": [...] } }`. A local
  entry has an `id`, and optionally a `command` and `args`: "If specified, this overrides the
  user's local configuration." A remote entry has an `id` and a `url`, "Required for custom remote
  servers and optional for pre-configured remote servers".
- **Not documented:**
  - what an entry matches a server by. `command`, `args` and `url` are described as replacing the
    developer's own configuration, not as values compared with it. Google's codelab gives its `id`s
    the names the developer's `mcp_config.json` uses, and a server added under another name
    "displays an `Unauthorized / Blocked by Admin Policy` state"
    (<https://codelabs.developers.google.com/google-workspace-mcp-antigravity-ge>, updated
    27 November 2026), but no page says whether a name, a command or a URL decides, or whether an
    entry can be a pattern;
  - what an unset or empty list allows. The settings page gives the **MCP servers** setting's
    default as "Disabled" and the allowlist's as "Not configured", and doesn't say what either
    allows;
  - whether a plugin's servers are checked against the list;
  - which versions enforce it.
- **Where it applies:** the console's controls apply "across the Antigravity App, Antigravity CLI
  (agy), and Antigravity IDE extensions" (<https://antigravity.google/docs/enterprise/>). In IDEs
  that reach Antigravity through the Agent Client Protocol, such as Android Studio and JetBrains
  IDEs, "administrator controls operate on a best-effort basis because the IDEs can inject their own
  MCP tools that aren't subject to enforcement" (settings page).
- **It has failed open before.** Antigravity CLI 1.1.11 fixed admin controls being skipped at
  startup, which "allowed every server for the next five minutes"; 1.5.24 fixed the allowlist
  "ignoring remote servers configured with `serverUrl` or `server_url` and failing open instead of
  failing closed when allowlist JSON is malformed" (`CHANGELOG.md`,
  google-antigravity/antigravity-cli at `d1e3e30a`).
- **Plugins: no allowlist.** Two switches, **Enable agent plugins** and **Enable the plugin
  marketplace** in the console, or `pluginControls.pluginsDisabled` and
  `pluginControls.marketplaceDisabled` in `admin_settings.json`, enforced from Antigravity app
  2.36.0 and CLI 1.5.16 (settings page). Neither names a plugin or a marketplace. Turning plugins
  off stops them "including their MCP servers, skills, and hooks", and built-in plugins keep
  running.
  - For a developer signed in with Gemini Enterprise, the console's policy is authoritative and the
    file's `pluginControls` is ignored. A console policy Antigravity can't fetch leaves plugins and
    the marketplace off.
  - An `admin_settings.json` that can't be read or parsed stops sign-in. Standalone `agy plugin`
    subcommands don't read the file, so with only `marketplaceDisabled` set they can still install
    from the marketplace.
