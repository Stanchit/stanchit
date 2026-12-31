/**
 * `stanchit policy export` and `stanchit policy check`.
 *
 * A failing `check` stops an unapproved server or plugin being merged, and nothing more: a
 * developer can still start it on their own machine. Claude Code, GitHub Copilot, Cursor and Codex
 * each enforce an MCP allowlist when an administrator deploys one, and Claude Code, Copilot and
 * Codex a plugin marketplace allowlist, so the approvals in `mcp.lock` can be written out in their
 * formats and enforced by the clients themselves, with nothing of this tool in the path. `check`
 * compares a deployed copy with what the lock approves, for the repository the policies are kept in.
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  claudeCodeHooks,
  type ClaudeCodeHook,
  compareCodexRequirements,
  comparePolicy,
  generatePolicies,
  hasDrift,
  POLICY_CLIENTS,
  policyDigest,
  policyInputFromLock,
  type PolicyClient,
  type PolicyDrift,
  type PolicyFloat,
  type PolicyInput,
  type PolicyNote,
  type Wrapper,
  enforcedAsPlain,
  wrappedCommand,
  wrapperProblem,
  wrapPolicyInput,
} from "@stanchit/core";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { own } from "../lib/own";
import { parse as parseToml } from "smol-toml";
import { withoutBom } from "../config/jsonc";
import { readLockfile } from "../lock/io";
import { refuseApiUrl } from "./push";
import { floatingRequest, launchedTransport, referenceOf } from "../lock/provenance";
import type { Lockfile } from "../lock/types";
import { isMcpServer } from "../lock/types";

export const DEFAULT_POLICY_DIR = "stanchit-policy";

export interface PolicyOptions {
  action: string | undefined;
  projectRoot: string;
  lockPath: string;
  /** `export`: where to write. Default `./stanchit-policy`. */
  out?: string;
  /** Which client, or `all`. `check` needs one. */
  client?: string;
  /** `export`: fail when any approved server or plugin cannot be named exactly, or floats. */
  strict: boolean;
  /** `check`: the deployed file to compare. */
  deployed?: string;
  json: boolean;
  /** `check`: compare with the control plane's approvals instead of the lock. */
  apiUrl?: string;
  /** `check --api`: a read token; or STANCHIT_TOKEN. */
  token?: string;
  /** `check --api`: narrow to one project. */
  project?: string;
  timeoutMs?: number;
  /** Allow each stdio server only when started through `stanchit run`. */
  wrap?: Wrapper;
  /** Claude Code's file runs the runtime hook before every MCP tool call (`--hook`). */
  hook?: ClaudeCodeHook;
}

function clientsFrom(value: string | undefined, action: "export" | "check"): PolicyClient[] | string {
  if (value === undefined || value === "all") {
    return action === "export" ? [...POLICY_CLIENTS] : `--client is required for check: one of ${POLICY_CLIENTS.join(", ")}`;
  }
  if ((POLICY_CLIENTS as readonly string[]).includes(value)) return [value as PolicyClient];
  return `unknown client "${value}": one of ${POLICY_CLIENTS.join(", ")}${action === "export" ? ", all" : ""}`;
}

/**
 * Approved servers whose command asks the registry for whatever is current. An exact allowlist
 * entry for `npx -y pkg` still lets every future release of `pkg` start, so it is worth saying,
 * with the exact spec the lock saw running where it saw one.
 */
function floatingServers(lock: Lockfile, input: PolicyInput, projectRoot: string): PolicyFloat[] {
  const notes: PolicyFloat[] = [];
  for (const entry of input.allow) {
    if (entry.command === undefined) continue;
    const [command, ...args] = entry.command;
    const reference = referenceOf(launchedTransport({ type: "stdio", command: command!, args, env: {} }), projectRoot);
    if (reference === undefined) continue;
    const pinned = own(lock.subjects, entry.name);
    const floating = floatingRequest(reference, isMcpServer(pinned) ? pinned.provenance : undefined);
    if (floating !== undefined) {
      notes.push({ subject: entry.name, kind: entry.plugin === undefined ? "server" : "plugin-server", asked: floating.asked, ...(floating.exact === undefined ? {} : { exact: floating.exact }) });
    }
  }
  return notes;
}

const WRAPPED = (wrapper: Wrapper) => `## Started through stanchit run

These policies allow each stdio server only when it is started through the launch wrapper, so a
developer's config has to start it that way too. For a server named \`memory\` that \`mcp.lock\`
pins as \`npx -y @modelcontextprotocol/server-memory@2.2.2\`, the config entry is:

\`\`\`json
"memory": {
  "command": ${JSON.stringify(wrapper.command[0])},
  "args": ${JSON.stringify(wrappedCommand(wrapper, "memory", ["npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"]).slice(1))}
}
\`\`\`

${
  wrapper.enforce === true
    ? `The wrapper runs as \`run --enforce\`. Before the server starts, it compares the command, the
artifact behind it and any code-loading variables (\`NODE_OPTIONS\`, \`LD_PRELOAD\`) with
\`${wrapper.lock}\`, and refuses to start a server that differs, or that it cannot check. It then
relays the server's stdin and stdout, and withholds every tool, prompt, resource and resource
template the lock does not approve, and instructions that differ from the lock's, writing what it
withheld to stderr, which the client keeps in its MCP logs. A remote server keeps its URL, and
nothing filters what it lists. Deploy the lock to \`${wrapper.lock}\` on every machine, beside the
policy.`
    : `The wrapper starts the server at once with the client's own stdin and stdout, so nothing of the
protocol passes through it. While the server runs, it compares the command, the artifact behind it
and any code-loading variables (\`NODE_OPTIONS\`, \`LD_PRELOAD\`) with \`${wrapper.lock}\`, and
writes what differs to stderr, which the client keeps in its MCP logs. It never refuses a server;
the policy does that. Deploy the lock to \`${wrapper.lock}\` on every machine, beside the policy.`
}

`;

const HOOKED = (hook: ClaudeCodeHook) => `## The runtime hook (Claude Code)

Claude Code's file also runs \`${hook.command}\` before every MCP tool call (\`hooks.PreToolUse\`,
matcher \`mcp__.*\`). It denies a call the organization's policy in Stanchit does not allow, from the
list \`stanchit device push\` keeps on the machine, so deploy the device job beside this file and run
it hourly. The control plane is never in a call's path: with no list on the machine the hook allows
every call, and with one older than its limit it does what the Policy page says to do with a call it
cannot decide. Install stanchit globally on every machine, at a pinned version, so that
\`${hook.command}\` starts without a download. Claude Code keeps managed hooks whatever a user's
or a project's settings say.

`;

const README = (digest: string, clients: PolicyClient[], wrapper?: Wrapper, hook?: ClaudeCodeHook) => {
  const sections: Record<PolicyClient, string> = {
    "claude-code": `## Claude Code

\`claude-code/managed-settings.d/50-stanchit.json\` is a drop-in: Claude Code merges it with the
administrator's own \`managed-settings.json\`. Copy it into the \`managed-settings.d/\` directory beside
that file:

- macOS: \`/Library/Application Support/ClaudeCode/managed-settings.d/\`
- Linux and WSL: \`/etc/claude-code/managed-settings.d/\`
- Windows: \`C:\\Program Files\\ClaudeCode\\managed-settings.d\\\`

\`allowManagedMcpServersOnly\` stops user, project and local settings from widening the list. Claude
Code reads it from every administrator source from v2.1.273.

Plugins: \`strictKnownMarketplaces\` lists the marketplace each approved plugin comes from, as the
repository declares it, and \`[]\` refuses every marketplace, the official one included. Claude Code
allows plugins by marketplace, not one by one, so approving one plugin lets a developer install
any other from the same marketplace by hand; their MCP servers are still refused unless approved.
\`enabledPlugins\` set to \`false\` refuses a plugin by name. \`disableCommandPluginSources\` refuses a
plugin whose marketplace entry is a command, which nothing can pin. The servers an approved plugin
brings are in \`allowedMcpServers\`; one that runs a file inside the plugin can't be named, because
the plugin's folder differs on every machine, so it is refused.

- If your organization delivers server-managed settings from the claude.ai console, Claude Code
  ignores the plugin keys in a managed settings file: paste these keys there instead.
- Under any marketplace allowlist, plugins kept in a skills folder stop loading unless your own
  managed settings add \`{ "source": "skills-dir" }\`, and \`--plugin-dir\` still loads a plugin
  unless they set \`disableSideloadFlags\`.
`,
    copilot: `## GitHub Copilot (and VS Code with Copilot)

Commit \`copilot/managed-settings.json\` to the default branch of the \`.github-private\` repository
your enterprise reads Copilot settings from, or deliver it by MDM. Copilot enforces it in the
Copilot app, Copilot CLI and VS Code. GitHub's built-in servers, such as the GitHub MCP server, are
always allowed, and servers a repository's custom agent profile defines aren't checked.

It carries the same \`strictKnownMarketplaces\` and \`enabledPlugins\` as Claude Code's file, which
Copilot reads too, except in the cloud agent's sandbox. VS Code applies the marketplace list when a
plugin is installed, so one installed before keeps loading until \`enabledPlugins\` refuses it by
name, and it never matches a marketplace kept in a subfolder of a repository (\`path\`).
`,
    cursor: `## Cursor (Enterprise)

- Paste each line of \`cursor/dashboard-allowlist.txt\` into the dashboard, under MCP Configuration,
  MCP Allowlist.
- Or distribute \`cursor/permissions.json\` to \`~/.cursor/permissions.json\` by MDM. It covers stdio
  servers only.

Entries are exact on purpose. Cursor's documentation suggests a leading \`*\`, but that turns an
entry into a suffix match that a wrapping shell command also satisfies. If Cursor resolves a
command to its full path (\`/usr/local/bin/npx ...\`), add that form as well.
`,
    codex: `## Codex

Merge \`codex/requirements.toml\` into your requirements: the Admin Console (Agent security, Edit as
TOML), or \`/etc/codex/requirements.toml\`. Codex matches the server's name as well as how it runs,
so each server must be named in the user's Codex config as it is in \`mcp.lock\`.

Plugins: \`[marketplaces]\` allows only the marketplaces approved plugins come from, and each approved
plugin's servers are listed under its own \`[plugins."<plugin>".mcp_servers]\`, since Codex doesn't
apply the top-level list to them. Codex checks a plugin's servers only once some plugin has such a
table, so with no Codex plugin approved, a plugin that doesn't exist gets an empty one. A
marketplace kept in the repository can't be named, so Codex refuses its plugins. Where a plugin in
an allowed marketplace fetches its own files from isn't checked.

Codex merges requirements from every layer table by table: servers, plugins and marketplace rules
another layer allows are added to these, and the highest layer that sets
\`restrict_to_allowed_sources\` decides it. The Codex IDE extension reads the same requirements.
`,
  };
  return `# MCP policy generated from mcp.lock

Policy digest: \`${digest}\`

Each file below makes a client refuse every MCP server that \`mcp.lock\` does not approve, and
Claude Code's, Copilot's and Codex's also every plugin marketplace. ${
    wrapper?.enforce === true
      ? `The client enforces it, and
\`stanchit run --enforce\` (below) refuses a stdio server that differs from the lock and withholds the
tools it lists that the lock does not approve. A policy names servers by how they start or where
they are reached, so for a remote server, which nothing filters, \`stanchit check\` in CI is what
catches a tool changed under the same name.`
      : hook !== undefined
        ? `The client enforces it,
and the runtime hook (below) checks each MCP tool call on the machine against the list kept there.
A policy names servers by how they start or where they are reached. It cannot see a tool's
definition, so a server that changes a tool under the same name still starts. \`stanchit check\` in
CI is what catches that.`
        : `The client enforces it;
Stanchit is not involved at runtime. A policy names servers by how they start or where they are
reached. It cannot see a tool's definition, so a server that changes a tool under the same name
still starts. \`stanchit check\` in CI is what catches that.`
  }

Check a deployed copy against the lock with \`stanchit policy check --client <client> --deployed <file>\`${wrapper ? ` --wrap --wrap-lock ${wrapper.lock}${wrapper.enforce === true ? " --enforce" : ""}` : ""}${hook ? " (--hook for Claude Code's)" : ""}.

${wrapper ? WRAPPED(wrapper) : ""}${hook ? HOOKED(hook) : ""}${clients.map((client) => sections[client]).join("\n")}`;
};

function printNotes(title: string, notes: PolicyNote[]): void {
  if (notes.length === 0) return;
  process.stdout.write(`\n${yellow(title)}\n`);
  for (const note of notes) {
    const where = note.client === undefined ? "" : `${dim(`[${note.client}]`)} `;
    process.stdout.write(`  ${where}${bold(visibleControls(note.subject))}: ${visibleControls(note.reason)}\n`);
  }
}

/** A path `policy export` would write through, which a checkout can commit as a symbolic link. */
export class LinkRefused extends Error {}

/**
 * Writes `target`, refusing a symbolic link at it or at any directory between `base` and it.
 *
 * The output folder sits in the checkout by default, and a pull request can commit any part of it
 * as a link: `stanchit-policy/cursor/dashboard-allowlist.txt` pointing at `.git/config` turned an
 * export into a write of the lock's text there, run by the next `git status`. Directories are
 * checked with `lstat` and created one at a time; the file is written new, beside the target with
 * `wx`, then renamed over it, which replaces a link at the target rather than following it.
 */
export async function writeUnlinked(base: string, target: string, content: string): Promise<void> {
  let current = base;
  const parts = relative(base, target).split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstat(current).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new LinkRefused(current);
    const last = index === parts.length - 1;
    if (!last && info === undefined) await mkdir(current);
    else if (!last && !info!.isDirectory()) throw new Error(`${current} exists and is not a directory`);
  }
  const temporary = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
  try {
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function runExport(options: PolicyOptions): Promise<ExitCode> {
  const clients = clientsFrom(options.client, "export");
  if (typeof clients === "string") {
    process.stderr.write(`${red(clients)}\n`);
    return EXIT_INCOMPLETE;
  }
  const lock = await readLockfile(options.lockPath, { projectRoot: options.projectRoot });
  const wrapProblem = options.wrap === undefined ? undefined : wrapperProblem(options.wrap);
  if (wrapProblem !== undefined) {
    process.stderr.write(`${red(`--wrap: ${wrapProblem}.`)}\n`);
    return EXIT_INCOMPLETE;
  }
  if (options.hook !== undefined && !clients.includes("claude-code")) {
    process.stderr.write(`${red("--hook goes into Claude Code's managed settings, and this export writes none: add --client claude-code, or leave --client out.")}\n`);
    return EXIT_INCOMPLETE;
  }
  const unwrapped = policyInputFromLock(lock);
  const input = options.wrap === undefined ? unwrapped : wrapPolicyInput(unwrapped, options.wrap);
  // Read before wrapping: wrapped, every command starts with stanchit's own, which is not the server's.
  // Only for what the policy still allows: wrapping leaves out a plugin's stdio server, which is said once, as left out.
  const allowed = new Set(input.allow.map((entry) => entry.name));
  const floating = floatingServers(lock, unwrapped, options.projectRoot).filter((note) => allowed.has(note.subject));
  const output = generatePolicies(input, clients, options.hook === undefined ? {} : { hook: options.hook });
  const digest = policyDigest(input);

  const outDir = resolve(options.projectRoot, options.out ?? DEFAULT_POLICY_DIR);
  /*
   * Inside the project, every directory from its root down is checked: the checkout is the pull
   * request's. A folder named outside it is the person's own choice, made on their machine, and is
   * created as given; only what is below it is checked.
   */
  const fromRoot = relative(options.projectRoot, outDir);
  const inProject = fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot));
  const base = inProject ? resolve(options.projectRoot) : outDir;
  if (!inProject) await mkdir(outDir, { recursive: true });
  const written: string[] = [];
  try {
    // Every path is a fixed one per client (see PolicyFile), so nothing here is named by the lock.
    for (const file of [...output.files, { client: clients[0]!, path: "README.md", content: README(digest, clients, options.wrap, options.hook) }]) {
      const target = join(outDir, file.path);
      await writeUnlinked(base, target, file.content);
      written.push(target);
    }
  } catch (error) {
    const message =
      error instanceof LinkRefused
        ? `${relative(options.projectRoot, error.message) || error.message} is a symbolic link, and policy export does not write through one: a checkout can commit a link there to send the files anywhere. Remove it, or pass --out.`
        : (error as Error).message;
    process.stderr.write(`${red(visibleControls(message))}\n`);
    return EXIT_INCOMPLETE;
  }

  const floats = [...floating, ...input.floating];
  /*
   * Under --enforce, a server the lock agreed to leave unaudited is allowed, and `run --enforce`
   * refuses it at launch: the lock pins nothing it lists. Said here, so the person deploying hears
   * it before a developer does.
   */
  const refusedAtLaunch =
    options.wrap?.enforce === true ? input.allow.filter((entry) => entry.command !== undefined && !isMcpServer(own(lock.subjects, entry.name))).map((entry) => entry.name) : [];
  const failing = options.strict && (input.skipped.length > 0 || output.notes.some((note) => note.partial !== true) || floats.length > 0);
  if (options.json) {
    const report = {
      digest,
      approved: input.allow.map((entry) => entry.name),
      denied: input.deny.map((entry) => entry.name),
      plugins: { approved: input.plugins.map((plugin) => plugin.key), refused: input.refusedPlugins.map((plugin) => plugin.key) },
      files: written,
      skipped: input.skipped,
      notes: output.notes,
      floating: floats,
      ...(options.wrap?.enforce === true ? { refusedAtLaunch } : {}),
      ...(options.hook === undefined ? {} : { hook: options.hook.command }),
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return failing ? EXIT_DRIFT : EXIT_CLEAN;
  }

  process.stdout.write(`${bold("Policy")} for ${input.allow.length} approved server(s) and ${input.plugins.length} approved plugin(s) ${dim(digest)}\n`);
  if (input.allow.length === 0 && input.plugins.length === 0) {
    process.stdout.write(`${yellow("Nothing is approved, so every file here refuses every MCP server, and every plugin marketplace where the client has a list for them.")}\n`);
  }
  for (const path of written) process.stdout.write(`  ${green("wrote")} ${relative(options.projectRoot, path) || path}\n`);
  if (options.hook !== undefined) {
    process.stdout.write(`${dim(`Claude Code's file runs ${visibleControls(options.hook.command)} before every MCP tool call; it decides from the list stanchit device push keeps on each machine.`)}\n`);
  }
  printNotes("Left out of every policy (fix these to have them allowed):", input.skipped);
  printNotes("Left out of one client's policy:", output.notes.filter((note) => note.partial !== true));
  printNotes("Allowed in only one of a client's files:", output.notes.filter((note) => note.partial === true));
  if (floating.length > 0) {
    process.stdout.write(`\n${yellow("Allowed by name, with the version left to the registry:")}\n`);
    for (const note of floating) {
      const fix = note.exact === undefined ? "pin an exact version" : `pin it as ${note.exact}`;
      process.stdout.write(`  ${bold(visibleControls(note.subject))}: asks for ${visibleControls(note.asked)}, so any release published under that name will start; ${visibleControls(fix)}\n`);
    }
  }
  if (input.floating.length > 0) {
    process.stdout.write(`\n${yellow("Allowed, with what a plugin installs left to a branch or a registry:")}\n`);
    for (const note of input.floating) {
      const fix = note.exact !== undefined ? `pin it as ${note.exact} in its marketplace entry` : "declare the marketplace with a full commit as its ref";
      process.stdout.write(`  ${bold(visibleControls(note.subject))}: ${visibleControls(note.asked)}, which can change with nothing in this repository changing; ${visibleControls(fix)}\n`);
    }
  }
  if (refusedAtLaunch.length > 0) {
    process.stdout.write(`\n${yellow("Allowed, and refused at launch by run --enforce, since the lock agreed to leave them unaudited and pins nothing they list:")}\n`);
    for (const name of refusedAtLaunch) process.stdout.write(`  ${bold(visibleControls(name))}: audit it with \`stanchit review\` where it can be reached, or export without --enforce\n`);
  }
  process.stdout.write(`\n${dim(`Where each file goes: ${relative(options.projectRoot, join(outDir, "README.md")) || join(outDir, "README.md")}`)}\n`);
  if (failing) process.stdout.write(`${red("--strict: some approved servers or plugins are not named exactly, or float.")}\n`);
  return failing ? EXIT_DRIFT : EXIT_CLEAN;
}

/** The file of a client's export that `check` compares: Codex's `requirements.toml`, and the JSON file of the others. */
function compared(client: PolicyClient, path: string): boolean {
  return path.endsWith(client === "codex" ? ".toml" : ".json");
}

/** Codex's `requirements.toml`, both copies read as TOML and compared in core. */
function compareCodex(expectedContent: string, deployedContent: string, read: (deployed: unknown) => unknown = (deployed) => deployed): PolicyDrift {
  let deployed: unknown;
  try {
    deployed = parseToml(withoutBom(deployedContent));
  } catch (error) {
    // The parser's first line only: the rest quotes the file.
    const first = ((error as Error).message ?? "").split("\n")[0]!.replace(/^Invalid TOML document: /, "");
    return { allowsUnapproved: [], missesApproved: [], missingDenials: [], problems: [`the deployed file is not valid TOML (${first}), and Codex does not load requirements it cannot parse`] };
  }
  return compareCodexRequirements(parseToml(expectedContent), read(deployed));
}

/** A JSON policy passed through `read`, or as it was when it is not JSON, for `comparePolicy` to refuse in its own words. */
function readJson(content: string, read: (parsed: unknown) => unknown): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  const after = read(parsed);
  return after === parsed ? content : JSON.stringify(after);
}

function printDrift(drift: PolicyDrift): void {
  const section = (title: string, items: string[]) => {
    if (items.length === 0) return;
    process.stdout.write(`\n${red(title)}\n`);
    for (const item of items) process.stdout.write(`  ${visibleControls(item)}\n`);
  };
  section("Allowed, but not approved:", drift.allowsUnapproved);
  section("Approved, but not allowed:", drift.missesApproved);
  section("Refused by the approved state, but not by the deployed policy:", drift.missingDenials);
  section("Weakens the policy:", drift.problems);
}

async function runCheck(options: PolicyOptions): Promise<ExitCode> {
  const clients = clientsFrom(options.client, "check");
  if (typeof clients === "string") {
    process.stderr.write(`${red(clients)}\n`);
    return EXIT_INCOMPLETE;
  }
  const client = clients[0]!;
  if (options.hook !== undefined && client !== "claude-code") {
    process.stderr.write(`${red("--hook is for Claude Code's managed settings: --client claude-code.")}\n`);
    return EXIT_INCOMPLETE;
  }
  if (options.deployed === undefined) {
    process.stderr.write(`${red("--deployed <file> is required: the policy file as deployed.")}\n`);
    return EXIT_INCOMPLETE;
  }
  const source = options.apiUrl === undefined ? "mcp.lock" : "the control plane";
  if (options.wrap !== undefined) {
    const problem = options.apiUrl !== undefined ? "the control plane builds its policies without the wrapper, so --wrap and --api cannot be combined yet" : wrapperProblem(options.wrap);
    if (problem !== undefined) {
      process.stderr.write(`${red(`--wrap: ${problem}.`)}\n`);
      return EXIT_INCOMPLETE;
    }
  }
  let expectedContent: string;
  // With --enforce, the same policy without it, to say so when that is the only difference.
  let expectedPlain: string | undefined;
  if (options.apiUrl === undefined) {
    const lock = await readLockfile(options.lockPath, { projectRoot: options.projectRoot });
    const input = policyInputFromLock(lock);
    const generate = (wrapper: Wrapper | undefined) =>
      generatePolicies(wrapper === undefined ? input : wrapPolicyInput(input, wrapper), [client], options.hook === undefined ? {} : { hook: options.hook }).files.find((file) => compared(client, file.path))!.content;
    expectedContent = generate(options.wrap);
    if (options.wrap?.enforce === true) expectedPlain = generate({ ...options.wrap, enforce: false });
  } else {
    const fetched = await fromControlPlane(client, options.apiUrl, options);
    if ("problem" in fetched) {
      process.stderr.write(`${red("policy check could not get the approved policy:")} ${visibleControls(fetched.problem)}\n`);
      return EXIT_INCOMPLETE;
    }
    expectedContent = fetched.content;
    // The control plane's file carries no hook of its own; the one asked for is looked for beside what it approves.
    if (options.hook !== undefined) {
      try {
        expectedContent = JSON.stringify({ ...(JSON.parse(expectedContent) as Record<string, unknown>), hooks: claudeCodeHooks(options.hook) });
      } catch {
        // Not JSON: compared as sent, which reports it.
      }
    }
  }
  let deployed: string;
  try {
    deployed = await readFile(resolve(options.projectRoot, options.deployed), "utf8");
  } catch (error) {
    process.stderr.write(`${red(`cannot read ${options.deployed}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`)}\n`);
    return EXIT_INCOMPLETE;
  }
  /*
   * Without --enforce, a deployed entry that starts the wrapper as `run --enforce` is the same entry
   * with the check added, so it is read without it. With --enforce, the comparison is exact.
   */
  const wrap = options.wrap;
  const read = wrap !== undefined && wrap.enforce !== true ? (parsed: unknown) => enforcedAsPlain(client, parsed, wrap) : (parsed: unknown) => parsed;
  const compare = (expected: string) => (client === "codex" ? compareCodex(expected, deployed, read) : comparePolicy(client, expected, readJson(deployed, read)));
  const drift = compare(expectedContent);
  if (wrap?.enforce === true && hasDrift(drift) && expectedPlain !== undefined && !hasDrift(compare(expectedPlain))) {
    drift.problems.push("it starts the servers through stanchit run without --enforce, so nothing refuses a server that differs from the lock or withholds what it lists");
  }
  const differs = hasDrift(drift);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ client, matches: !differs, ...drift }, null, 2)}\n`);
  } else if (differs) {
    process.stdout.write(`${bold(`The deployed ${client} policy differs from what ${source} approves.`)}\n`);
    printDrift(drift);
  } else {
    process.stdout.write(`${green("✓")} the deployed ${client} policy matches what ${source} approves\n`);
  }
  return differs ? EXIT_DRIFT : EXIT_CLEAN;
}

/**
 * The approved policy as the control plane builds it from its approvals, which a branch cannot
 * edit, rather than from a lock in the checkout.
 *
 * The same rules as `push` for where a token may go: https, or http to this machine, no
 * credentials in the address, and never a redirect. The token is a `read` token; its organization
 * is its own, so nothing else needs naming.
 */
async function fromControlPlane(client: PolicyClient, rawUrl: string, options: PolicyOptions): Promise<{ content: string } | { problem: string }> {
  const apiUrl = rawUrl.replace(/\/+$/, "");
  const refusal = refuseApiUrl(apiUrl);
  if (refusal) return { problem: refusal };
  const token = options.token ?? process.env["STANCHIT_TOKEN"] ?? "";
  if (!token) return { problem: "it needs a read token: --token <token> or STANCHIT_TOKEN." };
  if (/[\r\n\0]/.test(token)) return { problem: "the token contains a line break or a null, which cannot be sent as a header." };
  const query = new URLSearchParams({ client, ...(options.project === undefined ? {} : { project: options.project }) });
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/v1/policy/allowlists?${query}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  } catch (error) {
    return { problem: `could not reach the control plane: ${(error as Error).message.split(token).join("[redacted]")}` };
  }
  if (!response.ok) {
    const text = (await response.text()).slice(0, 300).split(token).join("[redacted]");
    return { problem: `the control plane answered ${response.status}: ${text}` };
  }
  let body: { files?: Array<{ client?: string; path?: string; content?: string }> };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    return { problem: "the control plane's answer was not JSON." };
  }
  const file = body.files?.find((candidate) => candidate.client === client && typeof candidate.path === "string" && compared(client, candidate.path));
  if (file === undefined || typeof file.content !== "string") return { problem: `the control plane sent no ${client} policy.` };
  return { content: file.content };
}

export async function runPolicy(options: PolicyOptions): Promise<ExitCode> {
  if (options.action === "export") return runExport(options);
  if (options.action === "check") return runCheck(options);
  process.stderr.write(`${red(`usage: stanchit policy <export|check>${options.action === undefined ? "" : ` (got "${options.action}")`}`)}\n`);
  return EXIT_INCOMPLETE;
}
