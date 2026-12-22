/**
 * Recording what else decides the code a stdio server runs. See `LockedLaunch` for why.
 *
 * Three things a pull request could change while the transport, the provenance and the surface all
 * stayed put, and `check` passed:
 *
 *   the environment   `NODE_OPTIONS=--import=./evil.mjs` in place of `--no-warnings`. Only the
 *                     variables' names were recorded, because values are usually credentials.
 *                     The variables that decide which code loads are not, so theirs are recorded,
 *                     as the configuration writes them.
 *
 *   launcher config   a project `.npmrc` with `node-options` or `script-shell` runs other code
 *                     behind an exact npm pin. Each such file in the project is hashed.
 *
 *   other files       `node -r ./hook.js server.js` pinned server.js and not hook.js, and
 *                     `npx tsx server.ts` pinned tsx and not server.ts, which is the server. Both
 *                     are hashed now, and where the script cannot be read with confidence the
 *                     server is said to be unverified rather than pinned by its runner alone.
 *
 * Only what the configuration and the repository state goes in, so the record is the same on a
 * laptop and in CI.
 */
import { resolve } from "node:path";
import { isCredentialName, redactArgs } from "@stanchit/core";
import type { ConfiguredStdio } from "../config/types";
import { portablePath } from "../config/discover";
import { readNodeEnvFile } from "../config/envfile";
import { own, setOwn } from "../lib/own";
import { hashRegularFile, readRegularFileSync, sha256 } from "./files";
import { ENV_FILE_FLAGS, PRELOAD_FLAGS, flagValues, nodeEnvFiles, preloadPath, splitOptions } from "./node-options";
import {
  EVAL_FLAGS,
  NPM_VALUE_FLAGS,
  RUNNER_VALUE_FLAGS,
  SCRIPT_FILE,
  SCRIPT_RUNNERS,
  UV_VALUE_FLAGS,
  commandName,
  firstPositional,
  looksLikePath,
  splitNpmSpec,
  splitPypiSpec,
  type ArtifactReference,
} from "./provenance";
import { afterSubcommand, configSettings, launcherConfigFiles } from "./source";
import type { LockedLaunch } from "./types";

/*
 * Variables whose value decides what code a process loads, or where a launcher finds it. A fixed
 * list rather than "everything that is not a credential", because most variables a server is given
 * are its own settings and some of those are secrets under names no rule can recognise.
 */
const CODE_LOADING_ENV = new Set([
  // Node and its relatives
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_PRESERVE_SYMLINKS", "NODE_ICU_DATA",
  "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE", "ELECTRON_RUN_AS_NODE", "DENO_DIR", "DENO_CERT", "BUN_INSTALL",
  // Python
  "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONUSERBASE", "PYTHONNOUSERSITE", "PYTHONSAFEPATH", "PYTHONWARNINGS",
  "PYTHONBREAKPOINT", "PYTHONINSPECT", "PYTHONPLATLIBDIR", "PYTHONEXECUTABLE", "PYTHONPYCACHEPREFIX", "VIRTUAL_ENV", "CONDA_PREFIX",
  // The dynamic loader, the shell, and where every launcher keeps its config, cache and tools
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "PATH", "BASH_ENV", "ENV", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  // Other runtimes MCP servers are written in
  "PERL5LIB", "PERL5OPT", "PERLLIB", "RUBYOPT", "RUBYLIB", "GEM_HOME", "GEM_PATH", "BUNDLE_GEMFILE", "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH", "DOTNET_STARTUP_HOOKS", "DOTNET_ADDITIONAL_DEPS", "CORECLR_PROFILER_PATH",
  "CORECLR_ENABLE_PROFILING", "GOFLAGS", "GOPROXY", "GOSUMDB", "GONOSUMDB", "GONOSUMCHECK", "GOINSECURE",
  // Who is trusted to serve a download
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  // Which container daemon runs `docker run`
  "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "CONTAINER_HOST",
]);
/** Whole families: every setting of these launchers can be given as a variable. */
const CODE_LOADING_PREFIXES = ["DYLD_", "NPM_CONFIG_", "UV_", "PIP_", "PIPX_", "YARN_", "BUN_CONFIG_", "PNPM_", "COREPACK_", "TS_NODE_", "TSX_"];

/** Whether a variable's value is recorded: one that decides what loads, and whose name does not say it is a credential. */
export function recordsValue(name: string): boolean {
  const upper = name.toUpperCase();
  if (!CODE_LOADING_ENV.has(upper) && !CODE_LOADING_PREFIXES.some((prefix) => upper.startsWith(prefix))) return false;
  return !isCredentialName(name);
}

/*
 * Runners: a package whose job is to run a script it is handed. Pinning the package pins the
 * runner, and the server is the script. For each, the flags it takes before the script, so the
 * script can be found without guessing: an unknown flag might take a value, and reading that value
 * as the script would pin the wrong file, which is worse than pinning none.
 */
interface Runner {
  /** Flags that take the next argument. Those in PRELOAD_FLAGS also name a file to hash. */
  values: ReadonlySet<string>;
  /** Flags that take nothing. */
  switches: ReadonlySet<string>;
  /** A subcommand that comes first: `mcp run file.py`. */
  subcommands?: ReadonlySet<string>;
  /** The script is `file.py:object`. */
  objectSuffix?: boolean;
}
const NODE_SWITCHES = new Set(["--no-warnings", "--no-deprecation", "--enable-source-maps", "--trace-warnings", "--experimental-strip-types", "--no-experimental-strip-types"]);
const TS_NODE: Runner = {
  values: new Set(["-r", "--require", "-P", "--project", "-O", "--compiler-options", "-C", "--compiler", "--cwd", "--scope-dir", "-I", "--ignore", "--dir"]),
  switches: new Set(["-T", "--transpile-only", "-H", "--compiler-host", "--esm", "--swc", "--files", "--pretty", "--skip-project", "--skip-ignore", "--prefer-ts-exts", "--log-error", "--emit", "--scope"]),
};
const PYTHON_RUN: Runner = {
  values: new Set(["-t", "--transport", "--host", "-p", "--port", "--path", "-l", "--log-level", "--python", "--with", "--project", "--with-requirements", "--with-editable", "-n", "--name"]),
  switches: new Set(["--no-banner", "--skip-env", "--reload", "--no-reload"]),
  subcommands: new Set(["run", "dev"]),
  objectSuffix: true,
};
const NPM_RUNNERS: Record<string, Runner> = {
  tsx: {
    values: new Set(["--tsconfig", "--env-file", "--import", "--require", "-r", "--include", "--exclude", "-C", "--conditions", "--clear-screen"]),
    switches: new Set([...NODE_SWITCHES, "--no-cache", "--watch"]),
  },
  "ts-node": TS_NODE,
  "ts-node-esm": TS_NODE,
  node: { values: RUNNER_VALUE_FLAGS, switches: NODE_SWITCHES },
  esno: { values: new Set(), switches: new Set() },
  jiti: { values: new Set(), switches: new Set() },
  "vite-node": { values: new Set(), switches: new Set() },
  "babel-node": { values: new Set(), switches: new Set() },
  "sucrase-node": { values: new Set(), switches: new Set() },
  nodemon: { values: new Set(), switches: new Set() },
};
/** A runner's package, where its binary has another name. */
const NPM_RUNNER_BINARIES: Record<string, string> = { "@babel/node": "babel-node", "@esbuild-kit/esno": "esno" };
const PYPI_RUNNERS: Record<string, Runner> = { mcp: PYTHON_RUN, fastmcp: PYTHON_RUN };

export interface LaunchRecord {
  launch: LockedLaunch;
  /** What could not be pinned, in words. Each makes the server unverified. */
  gaps: string[];
}

/** The binary a registry launcher runs, and the arguments after it, or nothing when there is none. */
function launchedBinary(transport: ConfiguredStdio, reference: ArtifactReference): { binary: string; rest: string[] } | undefined {
  const name = commandName(transport.command);
  const args = afterSubcommand(name, transport.args);
  if (reference.ecosystem === "npm") {
    const { positional, explicit, index } = firstPositional(args, NPM_VALUE_FLAGS, ["-p", "--package"]);
    if (positional === undefined || index === undefined) return undefined;
    const rest = args.slice(index + 1);
    if (explicit !== undefined) return { binary: positional, rest };
    const spec = splitNpmSpec(positional);
    if (!spec) return undefined;
    return { binary: NPM_RUNNER_BINARIES[spec.name] ?? spec.name.split("/").pop()!, rest };
  }
  if (reference.ecosystem === "pypi") {
    const { positional, explicit, index } = firstPositional(args, UV_VALUE_FLAGS, ["--from", "--spec"]);
    if (positional === undefined || index === undefined) return undefined;
    const rest = args.slice(index + 1);
    if (explicit !== undefined) return { binary: positional, rest };
    const spec = splitPypiSpec(positional);
    return spec ? { binary: spec.name, rest } : undefined;
  }
  return undefined;
}

/**
 * The script a runner is handed, and the files it preloads, or why they cannot be told.
 * `undefined` script with no gap means the runner was given no script at all.
 */
function runnerTargets(binary: string, runner: Runner, args: string[]): { script?: string; preloads: string[]; gap?: string } {
  const preloads: string[] = [];
  let rest = args;
  if (runner.subcommands) {
    if (!runner.subcommands.has(rest[0] ?? "")) return { preloads };
    rest = rest.slice(1);
  }
  for (let index = 0; index < rest.length; index += 1) {
    let arg = rest[index]!;
    // After `--` the next argument is the script, whatever it looks like.
    const afterDashes = arg === "--";
    if (afterDashes) {
      if (rest[index + 1] === undefined) return { preloads };
      arg = rest[index + 1]!;
    }
    if (!afterDashes && arg.startsWith("-") && arg.length > 1) {
      if (EVAL_FLAGS.has(arg) || /^--(?:eval|print)=/.test(arg)) return { preloads, gap: `${binary} is given code on its command line, and what that code loads is not pinned` };
      const equals = arg.indexOf("=");
      if (arg.startsWith("--") && equals > 0) {
        const flag = arg.slice(0, equals);
        if (PRELOAD_FLAGS.has(flag)) preloads.push(arg.slice(equals + 1));
        else if (!runner.values.has(flag)) return { preloads, gap: `${binary} is given ${flag} before its script, which this tool cannot read past` };
        continue;
      }
      if (runner.values.has(arg)) {
        if (PRELOAD_FLAGS.has(arg) && rest[index + 1] !== undefined) preloads.push(rest[index + 1]!);
        index += 1;
        continue;
      }
      if (runner.switches.has(arg)) continue;
      return { preloads, gap: `${binary} is given ${arg} before its script, which this tool cannot read past` };
    }
    const spec = runner.objectSuffix ? arg.replace(/:[A-Za-z_][\w.]*(?:\(\))?$/, "") : arg;
    if (!looksLikePath(spec) && !SCRIPT_FILE.test(spec)) return { preloads, gap: `${binary} runs ${arg}, which is not a file this tool can pin` };
    return { script: spec, preloads };
  }
  return { preloads };
}

/** A variable's value as the configuration writes it, with any credential written literally taken out. */
function writtenValue(transport: ConfiguredStdio, name: string): string {
  const raw = transport.asWritten?.env !== undefined && Object.hasOwn(transport.asWritten.env, name) ? transport.asWritten.env[name]! : transport.env[name]!;
  return redactArgs([raw])[0] ?? raw;
}

/** Commands that are Node programs, which read `--env-file` wherever it stands on their command line. */
const NODE_PROGRAMS = new Set(["node", "nodejs", "tsx", "ts-node", "ts-node-esm"]);
/** Launchers that are Node programs, and start one (the package's binary) with the arguments after the package. */
const NODE_LAUNCHERS = new Set(["npx", "pnpx", "npm", "pnpm", "yarn"]);

/**
 * The env files a server's command has read before the server runs, in order.
 *
 * A Node program reads them as Node finds them, after its script as well as before (see
 * `nodeEnvFiles`). A launcher is a Node program too, and so is what it starts, so its whole command
 * line counts. Deno and Bun read only their own options, before the script.
 */
function envFilesOf(name: string, args: readonly string[], runArgs: readonly string[]): Array<{ path: string; optional: boolean }> {
  if (NODE_PROGRAMS.has(name)) return nodeEnvFiles(args);
  if (NODE_LAUNCHERS.has(name)) return nodeEnvFiles(args, { untilDashes: false });
  if (name === "deno" || name === "bun") {
    return flagValues(runArgs, ENV_FILE_FLAGS, RUNNER_VALUE_FLAGS).map(({ flag, value }) => ({ path: value, optional: flag === "--env-file-if-exists" }));
  }
  return [];
}

/** What else decides the code this stdio server runs, and what of it could not be pinned. Never throws. */
export async function launchOf(
  transport: ConfiguredStdio,
  projectRoot: string,
  reference: ArtifactReference | undefined,
  /** The launch a lock holds, whose file pins are kept while the files' bytes match them; see `hashRegularFile`. */
  pinned?: LockedLaunch,
): Promise<LaunchRecord> {
  const base = transport.cwd ?? projectRoot;
  const gaps: string[] = [];
  /*
   * Keyed by names the configuration under audit chooses: a file's path, a variable's name. Written
   * with `setOwn`, as `hashTree` writes a plugin's files. A preload at the project's root named
   * `__proto__` was hashed and then assigned with `files[shown] = ...`, which the prototype setter
   * takes, so the record went without it and nothing said so. Found in a security review.
   */
  const env: Record<string, string> = {};
  const files: Record<string, string> = {};
  const config: Record<string, string> = {};

  for (const name of Object.keys(transport.env).sort()) if (recordsValue(name)) setOwn(env, name, writtenValue(transport, name));

  const hash = async (written: string, why: string): Promise<void> => {
    const path = resolve(base, written);
    const shown = portablePath(path, projectRoot);
    const read = await hashRegularFile(path, undefined, own(pinned?.files, shown));
    if ("integrity" in read) setOwn(files, shown, read.integrity);
    else gaps.push(`${why} ${shown}, which ${read.problem}`);
  };

  const name = commandName(transport.command);
  const interpreter = SCRIPT_RUNNERS.has(name) && !name.startsWith("python");
  const runArgs = (name === "deno" || name === "bun") && transport.args[0] === "run" ? transport.args.slice(1) : transport.args;

  /*
   * `node --env-file .env server.js` reads variables from a file, and Node honours NODE_OPTIONS
   * there. Only the code-loading ones are taken, with Node's precedence: files in the order given,
   * a later file's value over an earlier one's, and the configuration's own `env` over every file
   * (an empty value there included), since Node does not override what the process was started
   * with. The first file's value used to win, so `--env-file=.env --env-file=.env.local` with
   * NODE_OPTIONS added to `.env.local` passed `check` while Node ran it. Which files: `envFilesOf`.
   */
  const fromEnvFiles = new Map<string, string>();
  for (const { path: written, optional } of envFilesOf(name, transport.args, runArgs)) {
    const file = resolve(base, written);
    const read = await readNodeEnvFile(file);
    if (read instanceof Map) {
      for (const [key, value] of read) fromEnvFiles.set(key, value);
      continue;
    }
    // `--env-file-if-exists` may be missing. Any other file stops Node before anything runs, or is one this tool will not read.
    if (!optional || read.problem !== "does not exist") {
      gaps.push(`${portablePath(file, projectRoot)} is given to ${optional ? "--env-file-if-exists" : "--env-file"} and ${read.problem}`);
    }
  }
  for (const [key, value] of fromEnvFiles) {
    if (recordsValue(key) && !Object.hasOwn(transport.env, key)) setOwn(env, key, redactArgs([value])[0] ?? value);
  }

  // Preloads on the interpreter's own command line.
  if (interpreter) {
    for (const { value } of flagValues(runArgs, PRELOAD_FLAGS, RUNNER_VALUE_FLAGS)) {
      const path = preloadPath(value);
      if (path !== undefined) await hash(path, "it preloads");
    }
  }

  // Preloads in NODE_OPTIONS, which every Node process the server starts reads.
  const nodeOptions = Object.hasOwn(transport.env, "NODE_OPTIONS") ? transport.env["NODE_OPTIONS"] : fromEnvFiles.get("NODE_OPTIONS");
  if (nodeOptions !== undefined) {
    for (const { value } of flagValues(splitOptions(nodeOptions), PRELOAD_FLAGS, new Set())) {
      const path = preloadPath(value);
      if (path !== undefined) await hash(path, "NODE_OPTIONS preloads");
    }
  }

  // A runner fetched from a registry, and the script it is handed.
  if (reference && (reference.ecosystem === "npm" || reference.ecosystem === "pypi")) {
    const launched = launchedBinary(transport, reference);
    const runners = reference.ecosystem === "npm" ? NPM_RUNNERS : PYPI_RUNNERS;
    const runner = launched && Object.hasOwn(runners, launched.binary) ? runners[launched.binary] : undefined;
    if (launched && runner) {
      const targets = runnerTargets(launched.binary, runner, launched.rest);
      for (const preload of targets.preloads) {
        const path = preloadPath(preload);
        if (path !== undefined) await hash(path, `${launched.binary} preloads`);
      }
      if (targets.gap) gaps.push(targets.gap);
      if (targets.script !== undefined) await hash(targets.script, `${launched.binary} runs`);
    }
  }

  // The launcher's configuration files that are part of the project, by what they set (see `configSettings`).
  for (const file of launcherConfigFiles(transport, projectRoot)) {
    const read = readRegularFileSync(file);
    const shown = portablePath(file, projectRoot);
    if (Buffer.isBuffer(read)) {
      const settings = configSettings(file, read.toString("utf8"));
      if (settings.length > 0) setOwn(config, shown, sha256(Buffer.from(settings.join("\n"), "utf8")));
    } else if (read.problem !== "does not exist") {
      gaps.push(`the launcher reads ${shown}, which ${read.problem}`);
    }
  }

  const launch: LockedLaunch = {
    ...(Object.keys(env).length > 0 ? { env: sorted(env) } : {}),
    ...(transport.envFile ? { envFile: transport.envFile.asWritten } : {}),
    ...(Object.keys(config).length > 0 ? { config: sorted(config) } : {}),
    ...(Object.keys(files).length > 0 ? { files: sorted(files) } : {}),
  };
  return { launch, gaps };
}

function sorted(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
