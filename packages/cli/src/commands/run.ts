/**
 * `stanchit run --server <name> -- <command...>`: start an MCP server, and compare what started
 * with what `mcp.lock` pins while it runs.
 *
 * The client starts this in place of the server. The server is started at once, with the client's
 * own stdin, stdout and stderr, so not one byte of the protocol passes through this process and
 * the server starts no later than it would have: this is a launcher, not a proxy. It waits for the
 * server to exit, passes on the signals it is sent, and exits with the server's code.
 *
 * Meanwhile it compares, from the machine the server actually runs on:
 * - that the lock names this server at all;
 * - that it was started with the command the lock pins;
 * - that the artifact behind the command (an npm or PyPI release, an image, a file) is the one
 *   pinned, which is the part CI cannot see for a version left to the registry or a local file;
 * - that no variable which loads code (`NODE_OPTIONS`, `LD_PRELOAD`, ...) is set where it starts
 *   unless the lock records it, which a developer's shell can set and no CI run ever sees.
 *
 * Observe only, by default. A finding is written to stderr, which clients keep in their MCP logs,
 * and with `--log` appended to a file as a JSON line. Nothing is refused: refusing is the clients'
 * job, through the allowlists `policy export --wrap` writes, which only allow a server started this
 * way.
 *
 * With `--enforce`, and only then, it refuses and filters (`runEnforced`): the comparison runs
 * before the server starts, anything found or anything that could not be checked stops the launch,
 * and the protocol is relayed through `mcp/relay.ts`, which withholds the listed items the lock
 * does not approve. Without it, nothing below that function runs and the server gets the client's
 * stdio as it always has. The relay filters what passes through it and contains nothing: the
 * server runs as the client's user, and code of its own can reach the client by other ways than
 * its stdout. A sandbox or another user is the boundary for that (SECURITY.md).
 *
 * The server gets the client's environment, not the one npm built for this process. The usual
 * wrapper is `npx`, and npm puts the project's `node_modules/.bin` first on PATH and exports its
 * own configuration as `npm_config_*`: handed on, a `python3` committed to `node_modules/.bin`
 * started in place of the real one while the command still matched the lock, and the project's
 * registry became the one the server's own launcher fetched from. The pin is checked against the
 * person's own registry, never one the server's environment names.
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { constants } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { diffLockfiles, LOCKFILE_VERSION, redactArgs, redactCommand } from "@stanchit/core";
import crossSpawn from "cross-spawn";
import { expand } from "../config/expand";
import type { ConfiguredStdio } from "../config/types";
import { EXIT_DRIFT, EXIT_INCOMPLETE } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { readLockfile } from "../lock/io";
import { recordsValue } from "../lock/launch";
import { launchedTransport, PYPI_JSON_API, referenceOf, resolveReference } from "../lock/provenance";
import { fetchedElsewhere, shadowedLauncher, userNpmRegistry } from "../lock/source";
import type { LockedMcpServer, LockedTransport, Lockfile } from "../lock/types";
import { killProcessTree } from "../mcp/processes";
import { EnforcingRelay, LineSplitter, MAX_MESSAGE_BYTES, type RelayEvent } from "../mcp/relay";

export interface RunOptions {
  server: string | undefined;
  /** The server's command and arguments: everything after `--`. */
  command: string[];
  lockPath: string;
  /** Where the server starts, and where a relative script path is found. */
  cwd: string;
  /** Append each report to this file as a JSON line. */
  log?: string;
  /** Look up the artifact behind the command. Off with `--no-provenance`. */
  provenance: boolean;
  timeoutMs: number;
  /** Refuse a launch that differs from the lock, and withhold what the server lists that the lock does not approve. */
  enforce?: boolean;
}

export interface RunFinding {
  kind: string;
  severity: string;
  summary: string;
}

export interface RunReport {
  time: string;
  server: string;
  lock: string;
  /** `approved`: nothing differs. `differs`: something does. `unapproved`: the lock does not name it. */
  status: "approved" | "differs" | "unapproved";
  /** What became of the artifact comparison: `unverified` when it could not be established. */
  artifact: "matches" | "changed" | "unverified" | "not pinned" | "none" | "skipped";
  findings: RunFinding[];
}

export interface InspectOptions {
  server: string;
  command: string[];
  lockPath: string;
  cwd: string;
  env: Record<string, string | undefined>;
  provenance: boolean;
  timeoutMs: number;
  /** Swappable for tests, which must not depend on a public registry. */
  fetch?: typeof fetch;
  /** The person's home, whose `.npmrc` names the registry a pin is checked against. For tests. */
  home?: string;
  /** The lock already read, or why it could not be: `--enforce` reads it once for the comparison and the relay. */
  lock?: Lockfile | Error;
}

/*
 * The variables that make a process load code it was not told to on its command line. A subset of
 * what the lock records (`recordsValue`): PATH, HOME, proxies and certificate settings differ
 * between machines for ordinary reasons, and flagging them on every launch would bury the rest.
 */
const INJECTING = new Set([
  "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE",
  "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONINSPECT", "PYTHONBREAKPOINT",
  "LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH", "BASH_ENV", "ENV",
  "PERL5LIB", "PERL5OPT", "PERLLIB", "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH",
  "DOTNET_STARTUP_HOOKS", "DOTNET_ADDITIONAL_DEPS", "CORECLR_PROFILER_PATH", "CORECLR_ENABLE_PROFILING",
  "NPM_CONFIG_NODE_OPTIONS", "NPM_CONFIG_SCRIPT_SHELL",
]);

function injecting(name: string): boolean {
  const upper = name.toUpperCase();
  return (INJECTING.has(upper) || upper.startsWith("DYLD_")) && recordsValue(name);
}

/** The variables that pick where a launcher fetches the server from: the registry or index. */
const INDEX_VARIABLES = new Set([
  "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "PIP_FIND_LINKS", "UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "UV_DEFAULT_INDEX", "UV_INDEX",
  "UV_FIND_LINKS", "YARN_NPM_REGISTRY_SERVER", "BUN_CONFIG_REGISTRY",
]);

function choosesRegistry(name: string): boolean {
  const upper = name.toUpperCase();
  return (upper === "NPM_CONFIG_REGISTRY" || (upper.startsWith("NPM_CONFIG_@") && upper.endsWith(":REGISTRY")) || INDEX_VARIABLES.has(upper)) && recordsValue(name);
}

const sameRegistry = (a: string, b: string) => a.trim().replace(/\/+$/, "").toLowerCase() === b.trim().replace(/\/+$/, "").toLowerCase();

/** A value as a finding shows it: credentials left out, controls escaped. */
const shownValue = (value: string) => visibleControls(redactArgs([value])[0] ?? "");

/** A `node_modules/.bin` directory, as npm puts one on PATH for every directory from the project up. */
function packageBin(entry: string): boolean {
  const parts = entry.split(/[\\/]+/).filter((part) => part !== "");
  return parts.length >= 2 && parts.at(-1) === ".bin" && parts.at(-2) === "node_modules";
}

/**
 * The environment the server starts with: the client's, without what npm added to it.
 *
 * Every `node_modules/.bin` leaves PATH: npm puts the project's ahead of where the launcher really
 * is. Started by npm, the variables npm writes for its child go too (`npm_*`, `INIT_CWD`, `NODE`,
 * `COLOR`), unless the lock records that exact value for this server: then its config set it and
 * somebody approved it.
 */
export function serverEnvironment(env: Record<string, string | undefined>, recorded: Record<string, string> = {}, cwd = process.cwd()): Record<string, string> {
  const byNpm = env["npm_command"] !== undefined || env["npm_execpath"] !== undefined || env["npm_lifecycle_event"] !== undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const npmWrote = name.startsWith("npm_") || name === "INIT_CWD" || name === "NODE" || name === "COLOR";
    if (byNpm && npmWrote) {
      const pinned = Object.hasOwn(recorded, name) ? recorded[name] : undefined;
      if (pinned === undefined || expand(pinned, { workspaceFolder: cwd, env }).value !== value) continue;
    }
    out[name] = value;
  }
  for (const name of Object.keys(out)) {
    if (name.toUpperCase() === "PATH") out[name] = out[name]!.split(delimiter).filter((entry) => !packageBin(entry)).join(delimiter);
  }
  return out;
}

function lockedServer(lock: Lockfile, name: string): LockedMcpServer | undefined {
  if (!Object.hasOwn(lock.subjects, name)) return undefined;
  const subject = lock.subjects[name];
  return subject?.kind === "mcp-server" ? subject : undefined;
}

/** The command as written in the lock, and as a comparison sees both: variables filled, credentials left out. */
function commandsOf(transport: LockedTransport & { type: "stdio" }, command: string[], cwd: string, env: InspectOptions["env"]) {
  const written = [transport.command, ...(transport.args ?? [])];
  const context = { workspaceFolder: cwd, env };
  const filled = written.map((part) => expand(part, context).value);
  const comparable = (parts: string[]) => [redactCommand(parts[0] ?? ""), ...redactArgs(parts.slice(1))];
  return { written, expected: comparable(filled), actual: comparable(command) };
}

const shown = (parts: string[]) => visibleControls(parts.join(" "));

/** Compares a launch with the lock. Never throws: a problem reading the lock is a finding. */
export async function inspectLaunch(options: InspectOptions): Promise<RunReport> {
  const report: RunReport = { time: new Date().toISOString(), server: options.server, lock: options.lockPath, status: "approved", artifact: "skipped", findings: [] };
  const add = (kind: string, severity: string, summary: string) => report.findings.push({ kind, severity, summary });

  let lock: Lockfile;
  try {
    if (options.lock instanceof Error) throw options.lock;
    lock = options.lock ?? (await readLockfile(options.lockPath, { projectRoot: options.cwd }));
  } catch (error) {
    // "no lockfile at <path>" for a missing one: then nothing approves this server.
    add("lock.unreadable", "high", `the lock could not be read, so nothing approves this server: ${(error as Error).message}`);
    return { ...report, status: "unapproved" };
  }

  const locked = lockedServer(lock, options.server);
  const agreed = Object.hasOwn(lock.unaudited ?? {}, options.server) ? lock.unaudited?.[options.server] : undefined;
  const transport = locked?.transport ?? agreed?.transport;
  if (!transport) {
    add("server.unapproved", "high", agreed ? `the lock agrees to leave "${options.server}" unaudited but records no command for it` : `"${options.server}" is not in the lock`);
    return { ...report, status: "unapproved" };
  }
  if (transport.type !== "stdio") {
    add("server.transport.changed", "high", `the lock pins "${options.server}" as a remote server at ${transport.url}, and it was started as a command`);
    return { ...report, status: "differs" };
  }

  const { written, expected, actual } = commandsOf(transport, options.command, options.cwd, options.env);
  if (expected.length !== actual.length || expected.some((part, index) => part !== actual[index])) {
    add("server.command.changed", "high", `started as "${shown(actual)}", and the lock pins "${shown(written)}"`);
  }

  const npmRegistry = userNpmRegistry(options.home);
  if (!locked) {
    // Agreed to run unaudited: there is no artifact or launch record to compare.
    report.artifact = "none";
  } else if (options.provenance) {
    const env = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const written: ConfiguredStdio = { type: "stdio", command: options.command[0] ?? "", args: options.command.slice(1), env, cwd: options.cwd };
    // Through any `cmd /c`, as `init` read it.
    const started = launchedTransport(written);
    const reference = referenceOf(started, options.cwd);
    /*
     * Where the launcher fetches from, as CI asks it (`fetchedElsewhere`): a copy in node_modules,
     * a project .npmrc, a registry in the server's environment. Against the person's registry, as
     * this environment is the server's and naming a registry in it would make itself agree.
     */
    const context = { projectRoot: options.cwd, env: {}, registry: npmRegistry, ...(options.home ? { home: options.home } : {}) };
    const elsewhere = reference ? (shadowedLauncher(written, context) ?? fetchedElsewhere(started, reference, context)) : undefined;
    if (!reference) {
      report.artifact = "none";
    } else if (elsewhere) {
      report.artifact = locked.provenance ? "changed" : "unverified";
      add(
        locked.provenance ? "server.artifact.changed" : "server.artifact.unverified",
        locked.provenance ? "high" : "medium",
        locked.provenance
          ? `the lock pins ${visibleControls(locked.provenance.name)}${locked.provenance.version ? `@${visibleControls(locked.provenance.version)}` : ""}, and ${visibleControls(elsewhere)}: what runs is not what was pinned`
          : `what ${visibleControls(reference.name)} runs could not be checked: ${visibleControls(elsewhere)}`,
      );
    } else {
      const resolved = await resolveReference(reference, { timeoutMs: options.timeoutMs, fetch: options.fetch, npmRegistry, pypiIndex: PYPI_JSON_API });
      if (!resolved) {
        report.artifact = "unverified";
        add("server.artifact.unverified", "note", `what ${visibleControls(reference.name)} resolves to could not be established from here (offline, or the registry did not answer); the rest was compared`);
      } else if (!locked.provenance) {
        report.artifact = "not pinned";
        add("server.artifact.unpinned", "note", "the lock pins no artifact for this server; run init or review with a registry in reach to pin one");
      } else {
        /*
         * Everything but the provenance as the lock has it, so only the artifact can differ. The
         * digest is made to differ as well: with equal digests the engine adds that the declared
         * surface did not change, which is true in CI, where it read the surface, and not here.
         */
        const changes = diffLockfiles(
          { lockfileVersion: LOCKFILE_VERSION, subjects: { [options.server]: locked } },
          { lockfileVersion: LOCKFILE_VERSION, subjects: { [options.server]: { ...locked, provenance: resolved, digest: `${locked.digest}:launch` } } },
        );
        report.artifact = changes.length > 0 ? "changed" : "matches";
        for (const change of changes) add(change.kind, change.severity, visibleControls(change.summary));
      }
    }
  }

  const recorded = locked?.launch?.env ?? {};
  for (const [name, value] of Object.entries(options.env)) {
    if (value === undefined || value === "") continue;
    const loads = injecting(name);
    const fetches = choosesRegistry(name);
    if (!loads && !fetches) continue;
    const pinned = Object.hasOwn(recorded, name) ? recorded[name] : undefined;
    if (pinned !== undefined && expand(pinned, { workspaceFolder: options.cwd, env: options.env }).value === value) continue;
    // The person's own npm registry, exported by npm or set in their shell, is theirs to choose.
    if (pinned === undefined && name.toUpperCase() === "NPM_CONFIG_REGISTRY" && sameRegistry(value, npmRegistry)) continue;
    const what = loads ? "it decides what code the runtime loads" : "it decides which registry the launcher fetches the server from";
    add(
      "launch.env.injected",
      "medium",
      pinned === undefined
        ? `${visibleControls(name)} is set to "${shownValue(value)}" where the server starts, and the lock records no value for it; ${what}, so set it in the server's config if it is meant to be there`
        : `${visibleControls(name)} is "${shownValue(value)}" where the server starts, and the lock records "${shownValue(pinned)}"`,
    );
  }

  if (report.findings.some((finding) => finding.severity !== "note")) report.status = "differs";
  return report;
}

function emit(report: RunReport, suffix = ""): void {
  const name = bold(visibleControls(report.server));
  if (report.status === "approved") {
    const artifact = report.artifact === "matches" ? ", and its artifact matches the pin" : report.artifact === "unverified" ? `; ${yellow("its artifact could not be checked from here")}` : "";
    process.stderr.write(`stanchit run: ${name} ${green("matches mcp.lock")}${artifact}${suffix === "" ? "" : dim(suffix)}\n`);
  } else {
    process.stderr.write(`stanchit run: ${name} ${red(report.status === "unapproved" ? "is not approved by mcp.lock" : "differs from mcp.lock")} ${dim("(observe only: it was started anyway)")}\n`);
  }
  for (const finding of report.findings) {
    if (report.status === "approved" && finding.severity === "note" && finding.kind === "server.artifact.unverified") continue;
    process.stderr.write(`  ${finding.severity} ${finding.kind}: ${visibleControls(finding.summary)}\n`);
  }
}

/**
 * One JSON line at the end of the log, never through a link: the last part of the path is opened
 * with O_NOFOLLOW, and a log it creates is the person's alone (0600), since it records commands.
 *
 * A file already there is written only when it is a regular file of this user's that nobody else
 * can write. A log in a folder others can write to, such as `/tmp`, could be created first by
 * another account, which then read every report appended to it; and a FIFO there held `open`
 * until something read it, so `--enforce`, which writes the log before it starts the server,
 * never started it. Opened without blocking, so a FIFO is refused at once whether or not anything
 * reads it.
 */
export async function appendLog(path: string, line: string): Promise<void> {
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags, 0o600).catch((error: NodeJS.ErrnoException) => {
    // A FIFO nobody reads: opening it to write without blocking fails with ENXIO.
    throw error.code === "ENXIO" ? new Error(`${path} is not a regular file, so the log was not written there`) : error;
  });
  try {
    const info = await handle.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    const problem = !info.isFile()
      ? "is not a regular file"
      : uid !== undefined && info.uid !== uid
        ? "belongs to another user"
        : process.platform !== "win32" && (info.mode & 0o022) !== 0
          ? "can be written by other users"
          : undefined;
    if (problem !== undefined) throw new Error(`${path} ${problem}, so the log was not written there`);
    await handle.appendFile(line, "utf8");
  } finally {
    await handle.close();
  }
}

const WINDOWS = process.platform === "win32";

/*
 * The signals passed on to the server. Windows has none of POSIX's: Node reports Ctrl+C as SIGINT,
 * Ctrl+Break as SIGBREAK and the console closing as SIGHUP, and a process another one ends is
 * terminated outright, with nothing to catch or pass on.
 */
const FORWARDED: readonly NodeJS.Signals[] = WINDOWS ? ["SIGINT", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * The server started as the MCP SDK starts one, with cross-spawn, so `run` starts what `init` and
 * `check` audited, and what a client using the SDK would have started without `run`.
 *
 * On Windows a server is often a `.cmd` shim: `npx`, and anything npm installs globally. Node's
 * own `spawn` neither finds one by its bare name (it tries `.com` and `.exe` only) nor starts one
 * without a shell (EINVAL since Node 18.20.2 and 20.12.2, CVE-2024-27980), so `run -- npx ...`
 * answered "could not start npx: ENOENT" on every Windows machine, with and without `--enforce`.
 * cross-spawn finds the file through PATHEXT and runs a shim through cmd.exe with every argument
 * escaped for it, metacharacters included. Elsewhere it is Node's `spawn`, unchanged.
 */
function startServer(command: string, args: string[], options: SpawnOptions): ChildProcess {
  return crossSpawn(command, args, options);
}

/**
 * Passes a signal on. On Windows the server is ended with its whole process tree: a shim's server
 * runs under cmd.exe, and ending cmd.exe alone, which is all `kill` reaches, leaves it running.
 */
function passSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (WINDOWS && child.pid !== undefined) killProcessTree(child.pid);
  else child.kill(signal);
}

export async function runRun(options: RunOptions): Promise<number> {
  if (!options.server) {
    process.stderr.write(`${red("run needs --server <name>: the server's name in mcp.lock.")}\n`);
    return EXIT_INCOMPLETE;
  }
  const [command, ...args] = options.command;
  if (command === undefined) {
    process.stderr.write(`${red("run needs the server's command after --: stanchit run --server <name> -- <command> [args...]")}\n`);
    return EXIT_INCOMPLETE;
  }
  // A relative log lands in the project, which a pull request controls, link and all.
  if (options.log !== undefined && !isAbsolute(options.log)) {
    process.stderr.write(`${red("--log must be an absolute path: a relative one is written inside the project, which a pull request can fill with links.")}\n`);
    return EXIT_INCOMPLETE;
  }

  if (options.enforce) return runEnforced(options, command, args);

  /*
   * What the lock records for this server, so a value its config set and somebody approved is kept
   * when npm's are dropped. Read again by the comparison; a lock that cannot be read records nothing.
   */
  const recorded = await readLockfile(options.lockPath, { projectRoot: options.cwd })
    .then((lock) => lockedServer(lock, options.server!)?.launch?.env ?? {})
    .catch(() => ({}));
  const env = serverEnvironment(process.env, recorded, options.cwd);

  // The client's stdio, handed straight on: nothing of the protocol passes through this process.
  const child = startServer(command, args, { stdio: "inherit", cwd: options.cwd, env, windowsHide: true });
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`stanchit run: could not start ${visibleControls(redactCommand(command))}: ${(error as NodeJS.ErrnoException).code ?? visibleControls(error.message)}\n`);
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
  });
  const forward = (signal: NodeJS.Signals) => passSignal(child, signal);
  for (const signal of FORWARDED) process.on(signal, forward);

  const server = options.server;
  const inspection = inspectLaunch({ server, command: options.command, lockPath: options.lockPath, cwd: options.cwd, env, provenance: options.provenance, timeoutMs: options.timeoutMs })
    .then(async (report) => {
      emit(report);
      // The command with literal credentials left out, as the lock would hold it.
      if (options.log) {
        await appendLog(options.log, `${JSON.stringify({ ...report, command: [redactCommand(command), ...redactArgs(args)] })}\n`).catch((error: unknown) =>
          process.stderr.write(`stanchit run: could not write the log: ${visibleControls((error as Error).message ?? String(error))}\n`),
        );
      }
    })
    .catch((error: unknown) => process.stderr.write(`stanchit run: the comparison failed: ${visibleControls((error as Error).message ?? String(error))}\n`));

  const code = await exited;
  for (const signal of FORWARDED) process.off(signal, forward);
  // A report still waiting on a registry gets a moment to finish, not the server's shutdown held up.
  await Promise.race([inspection, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  return code;
}

/** Findings that say something could not be checked, rather than that something differs. */
const UNCHECKED = new Set(["lock.unreadable", "server.artifact.unverified", "server.artifact.unpinned", "server.unaudited"]);

export interface Refusal {
  /** 1 when something differs or is not approved, 2 when something could not be checked; 2 wins, as in `check`. */
  code: typeof EXIT_DRIFT | typeof EXIT_INCOMPLETE;
  headline: string;
  /** What to do about it, one line per cause. */
  fixes: string[];
}

/**
 * Why `--enforce` refuses to start a server, or nothing when it may start. Every finding refuses:
 * each says that something differs from the lock, or that it could not be compared, and `--enforce`
 * starts nothing it could not compare. A note in observe mode (a registry that did not answer, a
 * lock with no package pinned) is a refusal here.
 */
export function refusalOf(report: RunReport, lockPath: string): Refusal | undefined {
  if (report.findings.length === 0) return undefined;
  const kinds = report.findings.map((finding) => finding.kind);
  const unchecked = kinds.some((kind) => UNCHECKED.has(kind));
  const differs = kinds.some((kind) => !UNCHECKED.has(kind));
  const here = `the lock on this machine (${lockPath})`;
  const fixes = new Set<string>();
  for (const kind of kinds) {
    if (kind === "lock.unreadable") fixes.add(`put the approved mcp.lock at ${lockPath}: --enforce starts nothing while the lock cannot be read`);
    else if (kind === "server.unapproved") fixes.add(`approve it with \`stanchit init\` or \`stanchit review\` where mcp.lock is kept, and update ${here}`);
    else if (kind === "server.unaudited") fixes.add(`audit it with \`stanchit review\` where it can be reached, so mcp.lock pins what it lists, and update ${here}; or start it without --enforce`);
    else if (kind === "server.artifact.unverified") fixes.add("--enforce starts nothing it cannot check: make the check above possible (the package registry in reach, nothing pointing the launcher elsewhere) and start it again");
    else if (kind === "server.artifact.unpinned") fixes.add(`pin its package with \`stanchit review\`, with the registry in reach, where mcp.lock is kept, and update ${here}`);
    else fixes.add(`if the change is approved, accept it with \`stanchit review\` where mcp.lock is kept and update ${here}; otherwise start the server as the lock pins it`);
  }
  const headline = !differs ? "could not be checked against mcp.lock" : report.status === "unapproved" ? "is not approved by mcp.lock" : "differs from mcp.lock";
  return { code: unchecked ? EXIT_INCOMPLETE : EXIT_DRIFT, headline, fixes: [...fixes] };
}

function emitRefusal(report: RunReport, refusal: Refusal): void {
  process.stderr.write(`stanchit run: ${bold(visibleControls(report.server))} ${red(`was not started: it ${refusal.headline}`)} ${dim("(--enforce)")}\n`);
  for (const finding of report.findings) process.stderr.write(`  ${finding.severity} ${finding.kind}: ${visibleControls(finding.summary)}\n`);
  for (const fix of refusal.fixes) process.stderr.write(`  fix: ${visibleControls(fix)}\n`);
}

function emitRelay(server: string, event: RelayEvent): void {
  const name = bold(visibleControls(server));
  const shownItem = (item: string) => visibleControls(item === "" ? "(no name)" : item);
  switch (event.event) {
    case "withheld": {
      const what = event.noun === "instructions" ? "the server's instructions" : `${event.items.length} of ${event.listed} ${event.noun}${event.listed === 1 ? "" : "s"}`;
      const items = event.noun === "instructions" ? "" : `: ${event.items.map((entry) => `${shownItem(entry.item)} (${entry.why === "added" ? "new" : entry.why})`).join(", ")}`;
      process.stderr.write(`stanchit run: ${name}: ${yellow(`withheld ${what} from ${event.method}`)}, as mcp.lock does not approve ${event.items.length === 1 && event.noun !== "instructions" ? "it" : "them"}${items}\n`);
      for (const finding of event.findings) process.stderr.write(`  ${finding.severity} ${finding.kind}${finding.member === undefined ? "" : ` ${visibleControls(finding.member)}`}: ${visibleControls(finding.summary)}\n`);
      for (const entry of event.items) {
        if (entry.why === "unreadable") process.stderr.write(`  ${event.noun} ${shownItem(entry.item)} could not be read, so it is not approved: ${visibleControls(entry.reason ?? "")}\n`);
      }
      return;
    }
    case "refused":
      process.stderr.write(
        `stanchit run: ${name}: ${red(`refused ${event.method} ${shownItem(event.item)}`)}: ${event.reason === "withheld" ? `the ${event.noun} was withheld, as it differs from mcp.lock` : `mcp.lock does not pin that ${event.noun}`}\n`,
      );
      return;
    case "unreadable":
      process.stderr.write(`stanchit run: ${name}: ${red(`could not read the answer to ${event.method}`)}, so the client was sent an error: ${visibleControls(event.reason)}\n`);
      return;
    case "dropped":
      process.stderr.write(
        `stanchit run: ${name}: ${yellow(visibleControls(event.reason))}; not passed on${event.failed.length > 0 ? `, and the client was sent an error for ${event.failed.join(", ")}` : ""}\n`,
      );
      return;
  }
}

/** Writes each chunk, and stops reading `source` until `target` has room again. */
function forward(target: Writable, chunks: Buffer[], source: Readable): void {
  if (chunks.length === 0 || !target.writable) return;
  let room = true;
  for (const chunk of chunks) room = target.write(chunk) && room;
  if (!room && !source.isPaused()) {
    source.pause();
    target.once("drain", () => source.resume());
  }
}

const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/**
 * `run --enforce`: compare first, start only what matches, then relay the protocol.
 *
 * The lock is read once, so the comparison and the relay judge the same file. The server's stderr is
 * still the client's; its stdin and stdout pass through `EnforcingRelay`. Its exit code, the signals
 * passed on, and stdin closing reach it as they do without `--enforce`.
 */
async function runEnforced(options: RunOptions, command: string, args: string[]): Promise<number> {
  const server = options.server!;
  // One line at a time, in the order they happened.
  let logging: Promise<unknown> = Promise.resolve();
  const log = (entry: object): Promise<unknown> => {
    if (!options.log) return logging;
    const path = options.log;
    const text = `${JSON.stringify({ time: new Date().toISOString(), server, lock: options.lockPath, ...entry })}\n`;
    logging = logging.then(() =>
      appendLog(path, text).catch((error: unknown) => process.stderr.write(`stanchit run: could not write the log: ${visibleControls((error as Error).message ?? String(error))}\n`)),
    );
    return logging;
  };

  let lock: Lockfile | Error;
  try {
    lock = await readLockfile(options.lockPath, { projectRoot: options.cwd });
  } catch (error) {
    lock = error instanceof Error ? error : new Error(String(error));
  }
  const recorded = lock instanceof Error ? {} : (lockedServer(lock, server)?.launch?.env ?? {});
  const env = serverEnvironment(process.env, recorded, options.cwd);

  let report: RunReport;
  try {
    report = await inspectLaunch({ server, command: options.command, lockPath: options.lockPath, cwd: options.cwd, env, provenance: options.provenance, timeoutMs: options.timeoutMs, lock });
  } catch (error) {
    process.stderr.write(`stanchit run: ${bold(visibleControls(server))} ${red("was not started: the comparison failed")} ${dim("(--enforce)")}: ${visibleControls((error as Error).message ?? String(error))}\n`);
    return EXIT_INCOMPLETE;
  }
  /*
   * Agreed to run unaudited, and started as agreed: the lock pins nothing it lists, so there is
   * nothing to pass. Refused rather than started with every item withheld, which would hide why.
   */
  if (!(lock instanceof Error) && report.findings.length === 0 && !lockedServer(lock, server)) {
    report.status = "unapproved";
    report.findings.push({
      kind: "server.unaudited",
      severity: "high",
      summary: `the lock agrees to leave "${server}" unaudited, so it pins nothing the server lists, and --enforce passes only what the lock pins`,
    });
  }
  const logged = { ...report, command: [redactCommand(command), ...redactArgs(args)], enforce: true };
  const refusal = refusalOf(report, options.lockPath);
  if (refusal !== undefined || lock instanceof Error) {
    emitRefusal(report, refusal ?? { code: EXIT_INCOMPLETE, headline: "could not be checked against mcp.lock", fixes: [] });
    await log({ ...logged, started: false });
    return refusal?.code ?? EXIT_INCOMPLETE;
  }
  emit(report, " (--enforce)");
  await log({ ...logged, started: true });

  const child = startServer(command, args, { stdio: ["pipe", "pipe", "inherit"], cwd: options.cwd, env, windowsHide: true });
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`stanchit run: could not start ${visibleControls(redactCommand(command))}: ${(error as NodeJS.ErrnoException).code ?? visibleControls(error.message)}\n`);
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
  });
  const passOn = (signal: NodeJS.Signals) => passSignal(child, signal);
  for (const signal of FORWARDED) process.on(signal, passOn);

  const relay = new EnforcingRelay({
    lock,
    server,
    report: (event) => {
      emitRelay(server, event);
      void log(event);
    },
  });
  const input = process.stdin;
  const output = process.stdout;
  const toServer = child.stdin!;
  const fromServer = child.stdout!;
  // The server gone, a write to its stdin fails; it is the server's to say why, on its stderr.
  toServer.on("error", () => {});
  /*
   * The client stopped reading: the server's next write fails as it would have on the client's own
   * pipe, since its output is no longer read either.
   */
  const onOutputError = () => fromServer.destroy();
  output.on("error", onOutputError);

  const serverLines = new LineSplitter(
    MAX_MESSAGE_BYTES,
    (line) => forward(output, relay.fromServer(line).toClient, fromServer),
    (bytes) => forward(output, relay.serverTooLong(bytes).toClient, fromServer),
  );
  const serverDone = new Promise<void>((resolve) => {
    fromServer.on("data", (chunk: Buffer) => serverLines.push(chunk));
    fromServer.once("close", () => {
      const { rest, tooLong } = serverLines.end();
      if (rest !== undefined) relay.serverCutOff(rest.length);
      if (tooLong !== undefined) forward(output, relay.serverTooLong(tooLong).toClient, fromServer);
      resolve();
    });
  });

  const clientLines = new LineSplitter(
    MAX_MESSAGE_BYTES,
    (line) => {
      const out = relay.fromClient(line);
      forward(toServer, out.toServer, input);
      forward(output, out.toClient, input);
    },
    (bytes) => relay.clientTooLong(bytes),
  );
  const onInput = (chunk: Buffer) => clientLines.push(chunk);
  /*
   * The client closed its end: the server's stdin closes after the last whole line, and what was
   * left without a newline. That last piece is a message like any other, and goes through the relay
   * as one: a server reads a final line without its newline, so a call to a withheld tool sent that
   * way would otherwise reach it. What passes is written with a newline, as every line is.
   */
  const onInputEnd = () => {
    const { rest, tooLong } = clientLines.end();
    if (tooLong !== undefined) relay.clientTooLong(tooLong);
    if (rest !== undefined) {
      const out = relay.fromClient(rest);
      forward(toServer, out.toServer, input);
      forward(output, out.toClient, input);
    }
    toServer.end();
  };
  input.on("data", onInput);
  input.once("end", onInputEnd);

  const code = await exited;
  for (const signal of FORWARDED) process.off(signal, passOn);
  // What the server wrote before it left reaches the client before run does, unless a process it started holds its output open.
  await Promise.race([serverDone, settle(1_000)]);
  input.off("data", onInput);
  input.off("end", onInputEnd);
  input.pause();
  if (output.writableNeedDrain) await Promise.race([new Promise((resolve) => output.once("drain", resolve)), settle(2_000)]);
  output.off("error", onOutputError);
  await Promise.race([logging, settle(2_000)]);
  return code;
}
