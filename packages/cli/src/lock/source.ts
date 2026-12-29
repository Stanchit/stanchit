/**
 * Whether the launcher fetches a package from somewhere other than where it is checked.
 *
 * Provenance asks the registry what `foo@1.2.3` is and pins that. `npx --registry
 * https://elsewhere foo@1.2.3` runs whatever elsewhere serves under that name, and so does a
 * project `.npmrc` naming another registry, `uvx --index-url`, an index set in the environment,
 * or a copy already sitting in `node_modules`, which `npx` prefers to the registry. Each of those
 * pinned the public registry's hash next to code it does not describe, and reported the artifact
 * as checked. A server whose launcher looks somewhere else is reported as unverified instead:
 * there was something to check, and this run could not check the thing that runs.
 *
 * A registry the person running the audit chose (`npm_config_registry` in their own environment)
 * is the one the resolver asks too, so it agrees with itself and is not flagged. One chosen by
 * the configuration under audit is: that configuration is the thing being reviewed, and a
 * registry it picks can answer the audit's question one way and the launcher's another.
 *
 * Registries are not the only way to put other code behind a pin. A project `.npmrc` with
 * `node-options=--require=./inject.cjs` or `script-shell=./shell.sh` ran the attacker's code every
 * time `npx` started the pinned package, and `check` passed: provenance asks the registry, which
 * the file does not touch. So settings that make the launcher run something else, or fetch from
 * somewhere it chose, count here too. Where the configuration under audit can set them (a file in
 * the project, the server's `env`, the launcher's own flags) every such setting does; in a user's
 * own config, only the ones that run code with every package, since a cache or prefix a person
 * chose for their machine is not something a pull request did.
 *
 * Reads what each launcher documents and leaves out what needs running it to know: npm's global
 * config and global installs, `uv tool install`ed tools and Docker registry mirrors.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ConfiguredStdio } from "../config/types";
import { readRegularFileSync } from "./files";
import { optionsLoadCode } from "./node-options";
import type { ArtifactReference } from "./provenance";
import { NPM_PUBLIC, NPM_VALUE_FLAGS, UV_VALUE_FLAGS, commandName, isExact, looksLikePath, npmEnv as envValue, resolverNpmRegistry, throughCmd } from "./provenance";

const PYPI_PUBLIC = "https://pypi.org/simple";

type Env = Record<string, string | undefined>;

export interface SourceContext {
  projectRoot: string;
  /** The environment this process runs in, which the launcher inherits. */
  env?: Env;
  home?: string;
  /**
   * The npm registry the pin is checked against, when it is not the one this environment names.
   * `run`'s environment is the server's own, so it names the registry from the person's config.
   */
  registry?: string;
}

/**
 * The npm registry the person's own config names (`~/.npmrc`), or the public one. Nothing a project
 * or a server's environment sets: `run` checks a pin against this, never against a registry the
 * configuration under audit could have picked.
 */
export function userNpmRegistry(home: string = homedir()): string {
  return (readIni(join(home, ".npmrc"), {}).get("registry") ?? NPM_PUBLIC).replace(/\/+$/, "");
}

/** `registry.yarnpkg.com` serves npm's packages; trailing slashes and host case are not a different registry. */
export function canonicalRegistry(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const host = parsed.host.toLowerCase() === "registry.yarnpkg.com" ? "registry.npmjs.org" : parsed.host.toLowerCase();
    return `${parsed.protocol}//${host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

/** A config file's text, or nothing when it is missing or is not a small regular file (see `lock/files.ts`). */
function readSmall(path: string): string | undefined {
  const read = readRegularFileSync(path);
  return Buffer.isBuffer(read) ? read.toString("utf8") : undefined;
}

/** `key = value` lines, as `.npmrc` and `pip.conf` write them; keys lowercased, `${VAR}` expanded. */
function readIni(path: string, env: Env): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of (readSmall(path) ?? "").split(/\r?\n/)) {
    const match = /^\s*([^;#=\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const value = match[2]!.replace(/^(["'])(.*)\1$/, "$2").replace(/\$\{([^}]+)\}/g, (_, name: string) => env[name] ?? "");
    out.set(match[1]!.toLowerCase(), value);
  }
  return out;
}

/** Whether a path is inside the project, and so in the repository rather than on this machine. */
export function insideProject(path: string, projectRoot: string): boolean {
  const fromRoot = relative(resolve(projectRoot), resolve(path));
  return fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot));
}

/** npm's name for a setting however it was spelled: `node_options` and `NODE-OPTIONS` are `node-options`. */
function npmKey(key: string): string {
  return key.toLowerCase().replace(/(?!^)_/g, "-");
}

/*
 * npm settings that put other code behind a pin. `node-options` is copied into NODE_OPTIONS for
 * the package `npx` starts and `script-shell` is the shell that starts it, so either runs anything.
 * The rest change where the package comes from: an npx cache or global prefix the configuration
 * chose can hold a copy planted under the pinned name, which npx runs without checking it against
 * anything; another user or global config file can say anything; a proxy and a CA the
 * configuration chose can serve anything. `tag` and `before` decide which release a request that
 * names no exact version gets, and the resolver asks for `latest`.
 */
const NPM_RUNS_CODE = new Set(["node-options", "script-shell"]);
const NPM_MOVES_SOURCE = new Set([
  "cache", "prefix", "userconfig", "globalconfig", "package", "workspace", "workspaces", "node-gyp", "git", "proxy", "https-proxy", "ca", "cafile",
  "replace-registry-host",
]);
const NPM_PICKS_RELEASE = new Set(["tag", "before"]);

/**
 * The first npm setting in one level of config that puts other code behind the pin, if any.
 * `chosenByConfig` is true for a level the configuration under audit controls.
 */
function riskyNpmSetting(settings: Iterable<[string, string]>, chosenByConfig: boolean, exact: boolean): string | undefined {
  for (const [raw, value] of settings) {
    const key = npmKey(raw);
    if (key === "node-options" ? optionsLoadCode(value) : NPM_RUNS_CODE.has(key)) return key;
    if (!chosenByConfig) continue;
    if (NPM_MOVES_SOURCE.has(key) || (key === "strict-ssl" && value.trim().toLowerCase() === "false")) return key;
    if (!exact && NPM_PICKS_RELEASE.has(key)) return key;
  }
  return undefined;
}

/**
 * Variables that move where a launcher keeps its cache, its installed tools and its user config.
 * Set by the configuration to anything but what they already are, they point all three at a place
 * the configuration chose, which can hold a copy planted under the pinned name.
 */
const MOVES_LAUNCHER_HOME = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];

function movedLauncherHome(transport: ConfiguredStdio, context: SourceContext): string | undefined {
  const env = context.env ?? process.env;
  for (const name of MOVES_LAUNCHER_HOME) {
    if (!Object.hasOwn(transport.env, name)) continue;
    const value = transport.env[name];
    const already = name === "HOME" ? (context.home ?? env["HOME"] ?? homedir()) : env[name];
    if (value !== already) return `the server's environment sets ${name}, which moves the launcher's cache and user configuration to a place the configuration chose`;
  }
  return undefined;
}

/** npm's credential settings: per-registry ones are written `//host/:_authToken`, and these are the rest. */
const NPM_CREDENTIAL_KEYS = new Set(["_auth", "_authtoken", "_password", "username", "email", "always-auth", "otp", "certfile", "keyfile"]);

/**
 * The lines of a launcher config file that decide anything, for the lock to hash: comments, blank
 * lines and credentials left out. Empty when nothing else is there.
 *
 * Credentials are left out for two reasons. A token is not a setting, and a hash of a file holding
 * one is a hash of the token. And CI commonly writes a project `.npmrc` holding nothing but a token
 * line, which on a laptop is not there at all: hashed whole, that file made the lock differ between
 * the two, which is the one thing a committed lock cannot do. Without its credentials it is empty,
 * and an empty file is recorded as no file.
 */
export function configSettings(file: string, text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  const meaningful = lines.filter((line) => line.trim() !== "" && !/^\s*[#;]/.test(line));
  if (file.endsWith(".npmrc")) {
    return meaningful
      .map((line) => line.trim())
      .filter((line) => {
        const key = line.split("=")[0]!.trim();
        return !key.startsWith("//") && !NPM_CREDENTIAL_KEYS.has(npmKey(key));
      });
  }
  if (file.endsWith(".yarnrc.yml")) return meaningful.filter((line) => !/^\s*npm(?:AuthToken|AuthIdent|AlwaysAuth)\s*:/.test(line));
  return meaningful.filter((line) => !/^\s*(?:token|password|username)\s*=/.test(line));
}

/** The project's `.npmrc`, `.yarnrc.yml` and `bunfig.toml` that apply to this launch, where they are. */
export function launcherConfigFiles(transport: ConfiguredStdio, projectRoot: string): string[] {
  const name = commandName(transport.command);
  const base = transport.cwd ?? projectRoot;
  const prefix = npmPrefix(base);
  const npmFamily = ["npx", "pnpx", "bunx"].includes(name) || ((name === "pnpm" || name === "yarn") && transport.args[0] === "dlx") || (name === "npm" && (transport.args[0] === "exec" || transport.args[0] === "x"));
  const files: string[] = [];
  if (npmFamily) files.push(join(prefix, ".npmrc"));
  if (name === "yarn" && transport.args[0] === "dlx") files.push(join(prefix, ".yarnrc.yml"));
  if (name === "bun" || name === "bunx") files.push(join(resolve(base), "bunfig.toml"), join(prefix, "bunfig.toml"));
  return [...new Set(files)].filter((file) => insideProject(file, projectRoot));
}

/**
 * The launcher's own options: everything before the package, which is where a launcher reads its
 * flags. After it they belong to the server, and a server taking `--registry` is not a launcher
 * being told where to look. Each is its flag in lower case, its value, and the flag as written.
 */
export function launcherOptions(args: string[], valueFlags: Set<string>, explicitFlags: string[]): Array<[flag: string, value: string | undefined, written: string]> {
  const out: Array<[string, string | undefined, string]> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--" || !arg.startsWith("-") || arg.length === 1) break;
    const equals = arg.indexOf("=");
    if (arg.startsWith("--") && equals > 0) {
      out.push([arg.slice(0, equals).toLowerCase(), arg.slice(equals + 1), arg.slice(0, equals)]);
      continue;
    }
    if (valueFlags.has(arg) || explicitFlags.includes(arg)) {
      out.push([arg.toLowerCase(), args[index + 1], arg]);
      index += 1;
      continue;
    }
    out.push([arg.toLowerCase(), undefined, arg]);
  }
  return out;
}

/** The arguments after the launcher's own subcommand: `pnpm dlx`, `npm exec`, `uv tool run`. */
export function afterSubcommand(name: string, args: string[]): string[] {
  if ((name === "pnpm" || name === "yarn") && args[0] === "dlx") return args.slice(1);
  if (name === "npm" && (args[0] === "exec" || args[0] === "x")) return args.slice(1);
  if (name === "uv" && args[0] === "tool" && args[1] === "run") return args.slice(2);
  if (name === "pipx" && args[0] === "run") return args.slice(1);
  return args;
}

/** The directories from `start` up to the filesystem root. */
function ancestors(start: string): string[] {
  const out: string[] = [];
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    out.push(dir);
    if (dirname(dir) === dir) return out;
  }
}

/** npm's project: the nearest directory holding a `package.json` or `node_modules`, else where it started. */
function npmPrefix(start: string): string {
  return ancestors(start).find((dir) => existsSync(join(dir, "package.json")) || existsSync(join(dir, "node_modules"))) ?? resolve(start);
}

/**
 * A copy already in the project. `npx foo` runs a `foo` found in any `node_modules/.bin` above
 * it before asking a registry, and `npx foo@1.2.3` runs an installed `foo` that satisfies it.
 * `bunx` does the same. `pnpm dlx` and `yarn dlx` always fetch.
 *
 * Exported because it also decides whether a bare `npx foo` floats: when this is true, what runs
 * is whatever the project installed, which moves with the project's own lockfile and not with the
 * registry, and telling somebody it runs the latest release would be wrong.
 */
export function installedCopy(transport: ConfiguredStdio, reference: ArtifactReference, context: SourceContext): boolean {
  return installedCopyIn(transport, reference, context) !== undefined;
}

/** The folder whose `node_modules` holds that copy, which can be one above the project. */
export function installedCopyIn(transport: ConfiguredStdio, reference: ArtifactReference, context: SourceContext): string | undefined {
  const name = commandName(transport.command);
  if (name === "pnpm" || name === "yarn" || name === "pnpx") return undefined;
  const bin = reference.name.split("/").pop()!;
  return ancestors(transport.cwd ?? context.projectRoot).find(
    (dir) => existsSync(join(dir, "node_modules", ...reference.name.split("/"), "package.json")) || existsSync(join(dir, "node_modules", ".bin", bin)),
  );
}

/** A config file's location as a reader should see it: repo-relative, or under `~`, never a machine path. */
function shown(path: string, context: SourceContext): string {
  if (insideProject(path, context.projectRoot)) return relative(resolve(context.projectRoot), resolve(path)).split(/[\\/]/).join("/");
  const fromHome = relative(context.home ?? homedir(), path);
  return !fromHome.startsWith("..") && !isAbsolute(fromHome) ? `~/${fromHome.split(/[\\/]/).join("/")}` : path;
}

/**
 * The extensions Windows runs a command named without one by: PATHEXT's default, which cmd.exe and
 * cross-spawn go by, and which holds libuv's `.com` and `.exe`.
 */
const WINDOWS_RUNNABLE = [".com", ".exe", ".bat", ".cmd", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".msc"];

/**
 * A file that runs in place of the launcher on Windows, in the folder the server starts in.
 *
 * On Windows a command named without a path is looked for in the current folder before PATH, by
 * cmd.exe, by Node's `spawn` and by cross-spawn (which the MCP SDK starts servers with) alike. A
 * client starts a project's server in the project, so an `npx.cmd` committed there runs instead of
 * npx on every Windows machine, with the pin still describing the registry's release; a `node.exe`
 * there runs instead of node. Names are compared as Windows compares them, whatever the case.
 * Looked for on every platform, as the rest of this file is: a pull request is audited on Linux.
 */
function launcherInFolder(transport: ConfiguredStdio, context: SourceContext): string | undefined {
  if (transport.command === "" || looksLikePath(transport.command)) return undefined;
  const written = transport.command.toLowerCase();
  const extension = WINDOWS_RUNNABLE.find((each) => written.endsWith(each));
  const names = new Set(extension !== undefined ? [written] : WINDOWS_RUNNABLE.map((each) => `${written}${each}`));
  const folder = resolve(context.projectRoot, transport.cwd ?? ".");
  let entries: string[];
  try {
    entries = readdirSync(folder);
  } catch {
    return undefined;
  }
  const found = entries.find((entry) => names.has(entry.toLowerCase()));
  return found === undefined ? undefined : `${shown(join(folder, found), context)} is in the folder the server starts in, and on Windows runs in place of ${transport.command}`;
}

/**
 * Whether something in the folder the server starts in runs in place of its launcher on Windows:
 * the command as written, and each command a `cmd /c` in it runs. See `launcherInFolder`.
 */
export function shadowedLauncher(transport: ConfiguredStdio, context: SourceContext): string | undefined {
  let current: ConfiguredStdio | undefined = transport;
  for (let depth = 0; current !== undefined && depth < 5; depth += 1) {
    const found = launcherInFolder(current, context);
    if (found !== undefined) return found;
    current = throughCmd(current)?.inner;
  }
  return undefined;
}

/** Why a setting found in launcher config matters, in the words the report uses. */
function settingReason(where: string, key: string, runsCode: boolean): string {
  return `${where} sets ${key}, which ${runsCode ? "runs other code whenever the launcher starts the package" : "changes what the launcher runs under the pinned name"}`;
}

function npmElsewhere(transport: ConfiguredStdio, reference: ArtifactReference, context: SourceContext): string | undefined {
  const env = context.env ?? process.env;
  const name = commandName(transport.command);
  const base = transport.cwd ?? context.projectRoot;
  const launcherEnv: Env = { ...env, ...transport.env };
  const options = launcherOptions(afterSubcommand(name, transport.args), NPM_VALUE_FLAGS, ["-p", "--package"]);
  const prefix = npmPrefix(base);
  const home = context.home ?? homedir();

  if (installedCopy(transport, reference, context)) return "a copy installed in node_modules runs instead of the registry's";
  const moved = movedLauncherHome(transport, context);
  if (moved) return moved;

  // npm config, highest precedence first: the command line, the environment, the project, the user.
  const cli = new Map(options.filter(([flag]) => flag.startsWith("--")).map(([flag, value]) => [flag.slice(2), value ?? ""]));
  const userconfig = cli.get("userconfig") ?? envValue(launcherEnv, "npm_config_userconfig");
  const projectRc = join(prefix, ".npmrc");
  const userRc = userconfig ? resolve(base, userconfig) : join(home, ".npmrc");
  const projectSettings = readIni(projectRc, launcherEnv);
  const userSettings = readIni(userRc, launcherEnv);
  const levels: Array<(key: string) => string | undefined> = [
    (key) => cli.get(key),
    (key) => envValue(launcherEnv, `npm_config_${key}`),
    (key) => projectSettings.get(key),
    (key) => userSettings.get(key),
  ];
  const setting = (key: string): string | undefined => {
    for (const level of levels) {
      const value = level(key);
      if (value !== undefined) return value;
    }
    return undefined;
  };

  const scope = reference.name.startsWith("@") ? reference.name.slice(0, reference.name.indexOf("/")).toLowerCase() : undefined;
  const registry = (scope ? setting(`${scope}:registry`) : undefined) ?? setting("registry") ?? NPM_PUBLIC;
  const expected = context.registry ?? resolverNpmRegistry(env);
  if (canonicalRegistry(registry) !== canonicalRegistry(expected)) return "the launcher is pointed at a different npm registry";

  /*
   * Every other setting that puts different code behind the pin, level by level. The person running
   * the audit's own environment is not one of them: the launcher does not inherit it (the server is
   * started with a minimal environment plus its own `env`), and it is not the configuration's doing.
   */
  const exact = isExact(reference);
  const fromEnv = Object.entries(transport.env).filter(([key]) => /^npm_config_/i.test(key)).map(([key, value]) => [key.slice("npm_config_".length), value] as [string, string]);
  const levelsToCheck: Array<{ settings: Iterable<[string, string]>; chosenByConfig: boolean; where: (key: string) => string }> = [
    // `-p`/`--package` on the command line is how the pinned package itself is named.
    { settings: [...cli].filter(([key]) => key !== "package"), chosenByConfig: true, where: () => "the launcher's command line" },
    { settings: fromEnv, chosenByConfig: true, where: (key) => `the server's environment (npm_config_${key.replace(/-/g, "_")})` },
    { settings: projectSettings, chosenByConfig: insideProject(projectRc, context.projectRoot), where: () => shown(projectRc, context) },
    // A user config the configuration moved into the project (`userconfig`, HOME) is the project's. One outside it: see `machineSettings`.
    ...(insideProject(userRc, context.projectRoot) ? [{ settings: userSettings, chosenByConfig: true, where: () => shown(userRc, context) }] : []),
  ];
  for (const level of levelsToCheck) {
    if (!level.chosenByConfig) continue;
    const key = riskyNpmSetting(level.settings, true, exact);
    if (key) return settingReason(level.where(npmKey(key)), key, NPM_RUNS_CODE.has(key));
  }

  // Yarn Berry and Bun keep their registry, and their own ways to run other code, in their own files.
  if (name === "yarn") {
    for (const file of [join(prefix, ".yarnrc.yml"), join(home, ".yarnrc.yml")]) {
      const text = readSmall(file) ?? "";
      const server = /^\s*npmRegistryServer:\s*["']?([^"'\s#]+)/m.exec(text)?.[1];
      if ((server && canonicalRegistry(server) !== canonicalRegistry(context.registry ?? resolverNpmRegistry(env))) || /^\s*npmScopes:/m.test(text)) {
        return "the launcher is pointed at a different npm registry";
      }
      const risky = insideProject(file, context.projectRoot) ? riskyYarnSetting(text, true) : undefined;
      if (risky) return settingReason(shown(file, context), risky, YARN_RUNS_CODE.has(risky));
    }
  }
  if (name === "bunx" || name === "bun") {
    for (const file of bunConfigFiles(transport, context)) {
      const text = readSmall(file) ?? "";
      if (/^\s*(?:registry\s*=|\[install\.scopes\])/m.test(text)) return "the launcher is pointed at a different npm registry";
      const risky = insideProject(file, context.projectRoot) ? riskyBunSetting(text, true) : undefined;
      if (risky) return settingReason(shown(file, context), risky, risky === "preload");
    }
  }
  return undefined;
}

/*
 * Yarn's: `yarnPath` replaces yarn itself with a file, and `plugins` loads files into it. The rest
 * move the cache, or route fetches through a host or a CA the configuration picked.
 */
const YARN_RUNS_CODE = new Set(["yarnPath", "plugins"]);
const YARN_MOVES_SOURCE = ["cacheFolder", "globalFolder", "httpProxy", "httpsProxy", "caFilePath", "unsafeHttpWhitelist", "packageExtensions"];

function riskyYarnSetting(text: string, chosenByConfig: boolean): string | undefined {
  for (const key of [...YARN_RUNS_CODE, ...(chosenByConfig ? YARN_MOVES_SOURCE : [])]) {
    if (new RegExp(`^\\s*${key}\\s*:`, "m").test(text)) return key;
  }
  if (chosenByConfig && /^\s*enableStrictSsl\s*:\s*false\b/m.test(text)) return "enableStrictSsl";
  return undefined;
}

/** Bun's config files, project and user. `bunfig.toml` beside the project, `.bunfig.toml` in a home. */
function bunConfigFiles(transport: ConfiguredStdio, context: SourceContext): string[] {
  const base = transport.cwd ?? context.projectRoot;
  const home = context.home ?? homedir();
  // Only an absolute XDG_CONFIG_HOME counts, as the specification says (see lib/config-home.ts).
  const configured = (context.env ?? process.env)["XDG_CONFIG_HOME"];
  const xdg = configured !== undefined && isAbsolute(configured) ? configured : undefined;
  return [
    ...new Set([
      join(resolve(base), "bunfig.toml"),
      join(npmPrefix(base), "bunfig.toml"),
      join(home, ".bunfig.toml"),
      join(home, "bunfig.toml"),
      ...(xdg ? [join(xdg, ".bunfig.toml")] : []),
    ]),
  ];
}

/** Bun's `preload` runs files before every script; a cache or global directory the configuration chose can hold a planted copy. */
function riskyBunSetting(text: string, chosenByConfig: boolean): string | undefined {
  if (/^\s*preload\s*=/m.test(text)) return "preload";
  if (/^\s*\[run\][^[]*^\s*shell\s*=/ms.test(text)) return "shell";
  if (chosenByConfig && /^\s*(?:\[install\.cache\]|globalDir\s*=|globalBinDir\s*=)/m.test(text)) return "the install cache or global directory";
  return undefined;
}

/** Flags with which uv and pipx take a package from somewhere other than PyPI. */
const PYPI_SOURCE_FLAGS = new Set([
  "--index", "--index-url", "-i", "--extra-index-url", "--default-index", "--find-links", "-f", "--no-index", "--pip-args", "--config-file",
]);
/** The same, as environment variables: uv's, and pip's for pipx. */
const PYPI_SOURCE_ENV = [
  "UV_INDEX", "UV_INDEX_URL", "UV_DEFAULT_INDEX", "UV_EXTRA_INDEX_URL", "UV_FIND_LINKS", "UV_NO_INDEX", "UV_CONFIG_FILE",
  "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "PIP_FIND_LINKS", "PIP_NO_INDEX", "PIP_CONFIG_FILE",
];
const PYPI_INDEX_KEY = /^\s*(?:index-url|extra-index-url|default-index|find-links|no-index|\[\[(?:tool\.uv\.)?index\]\])/m;

/*
 * The rest of what the server's environment can tell uv, pip and pipx that puts other code behind
 * the pin: a tool directory or cache it chose, which can hold an environment planted under the
 * pinned name and is used as it is found; overrides and constraints that swap what installs; a
 * Python downloaded from a mirror it chose; a host whose certificate is not checked. A request
 * that names no exact release is also moved by a cut-off date.
 */
const PYPI_RUNS_ELSEWHERE_ENV = [
  "UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "UV_CACHE_DIR", "UV_OVERRIDE", "UV_CONSTRAINT", "UV_BUILD_CONSTRAINT", "UV_PYTHON_INSTALL_MIRROR",
  "UV_PYPY_INSTALL_MIRROR", "UV_PYTHON_DOWNLOADS_JSON_URL", "UV_INSECURE_HOST", "PIPX_HOME", "PIPX_SHARED_LIBS", "PIP_CACHE_DIR",
  "PIP_CONSTRAINT", "PIP_TRUSTED_HOST", "PIP_CERT", "PIP_TARGET", "PIP_PREFIX",
];
const PYPI_PICKS_RELEASE_ENV = ["UV_EXCLUDE_NEWER", "PIP_UPLOADED_PRIOR_TO"];

function pypiElsewhere(transport: ConfiguredStdio, reference: ArtifactReference, context: SourceContext): string | undefined {
  const env = context.env ?? process.env;
  const name = commandName(transport.command);
  const base = transport.cwd ?? context.projectRoot;
  const home = context.home ?? homedir();
  const launcherEnv: Env = { ...env, ...transport.env };

  if (launcherOptions(afterSubcommand(name, transport.args), UV_VALUE_FLAGS, ["--from", "--spec"]).some(([flag]) => PYPI_SOURCE_FLAGS.has(flag))) {
    return "the launcher is given another package index";
  }
  for (const variable of PYPI_SOURCE_ENV) {
    const value = launcherEnv[variable];
    if (value && canonicalRegistry(value) !== PYPI_PUBLIC) return "the launcher is given another package index";
  }
  const moved = movedLauncherHome(transport, context);
  if (moved) return moved;
  for (const variable of [...PYPI_RUNS_ELSEWHERE_ENV, ...(isExact(reference) ? [] : PYPI_PICKS_RELEASE_ENV)]) {
    if (transport.env[variable]) return settingReason("the server's environment", variable, false);
  }

  // uv's project and user config, and pip's for pipx.
  const files = [
    ...ancestors(base).flatMap((dir) => [join(dir, "uv.toml"), join(dir, "pyproject.toml")]),
    join(isAbsolute(launcherEnv["XDG_CONFIG_HOME"] ?? "") ? launcherEnv["XDG_CONFIG_HOME"]! : join(home, ".config"), "uv", "uv.toml"),
    "/etc/uv/uv.toml",
    ...(name === "pipx"
      ? [join(home, ".config", "pip", "pip.conf"), join(home, ".pip", "pip.conf"), join(home, "Library", "Application Support", "pip", "pip.conf"), "/etc/pip.conf"]
      : []),
  ];
  for (const file of files) {
    const text = readSmall(file);
    if (text === undefined) continue;
    if (file.endsWith("pyproject.toml") && !/\[\[?tool\.uv/.test(text)) continue;
    if (PYPI_INDEX_KEY.test(text) && !indexIsPublic(text)) return "a config file gives the launcher another package index";
  }
  return undefined;
}

/** A config that names an index, but only PyPI's own. */
function indexIsPublic(text: string): boolean {
  const urls = [...text.matchAll(/^\s*(?:index-url|extra-index-url|default-index|url)\s*=\s*["']?([^"'\s#]+)/gm)].map((match) => match[1]!);
  return urls.length > 0 && urls.every((url) => canonicalRegistry(url) === PYPI_PUBLIC) && !/^\s*(?:find-links|no-index)/m.test(text);
}

/**
 * Where this machine's own configuration sends a launcher for its packages, when that is not the
 * public registry: the person's or the job's npm or uv settings, not the project's and not the
 * server's. In words, for a reason.
 *
 * For a server started in a container, which is given none of it. A package that exists only on a
 * company's registry would be asked for by name on the public one there, where anybody could have
 * taken the name, and would be handed the server's own credentials. Any other registry counts,
 * one for a single scope included: which packages a start ends up asking for is not on its command
 * line.
 */
export function machineRegistry(ecosystem: "npm" | "pypi", context: Pick<SourceContext, "env" | "home"> = {}): string | undefined {
  const env = context.env ?? process.env;
  const home = context.home ?? homedir();
  const named = (path: string) => {
    const fromHome = relative(home, path);
    return !fromHome.startsWith("..") && !isAbsolute(fromHome) ? `~/${fromHome.split(/[\\/]/).join("/")}` : path;
  };
  if (ecosystem === "npm") {
    const other = (settings: Iterable<[string, string]>) => [...settings].some(([key, value]) => /(?:^|:)registry$/i.test(key) && value !== "" && canonicalRegistry(value) !== NPM_PUBLIC);
    const variable = Object.entries(env).find(([key, value]) => /^npm_config_/i.test(key) && value !== undefined && other([[key.slice("npm_config_".length), value]]));
    if (variable !== undefined) return `${variable[0]} names another npm registry`;
    const userRc = envValue(env, "npm_config_userconfig") ?? join(home, ".npmrc");
    if (other(readIni(userRc, env))) return `${named(userRc)} names another npm registry`;
    const bunfig = [join(home, ".bunfig.toml"), join(home, "bunfig.toml")].find((file) => /^\s*(?:registry\s*=|\[install\.scopes\])/m.test(readSmall(file) ?? ""));
    return bunfig !== undefined ? `${named(bunfig)} names another npm registry` : undefined;
  }
  const variable = PYPI_SOURCE_ENV.find((name) => env[name] && canonicalRegistry(env[name]) !== PYPI_PUBLIC);
  if (variable !== undefined) return `${variable} names another package index`;
  const config = isAbsolute(env["XDG_CONFIG_HOME"] ?? "") ? env["XDG_CONFIG_HOME"]! : join(home, ".config");
  const file = [join(config, "uv", "uv.toml"), "/etc/uv/uv.toml"].find((path) => {
    const text = readSmall(path);
    return text !== undefined && PYPI_INDEX_KEY.test(text) && !indexIsPublic(text);
  });
  return file !== undefined ? `${named(file)} names another package index` : undefined;
}

/**
 * Why the launcher may run something other than what the pin would describe, or nothing when it
 * asks the same registry the resolver does and runs only what it fetched. Images are not
 * considered here, since an image reference names its own registry, and a file is hashed where it
 * lies -- except under Bun, whose config can preload other files ahead of it.
 */
export function fetchedElsewhere(transport: ConfiguredStdio, reference: ArtifactReference, context: SourceContext): string | undefined {
  if (reference.ecosystem === "npm") return npmElsewhere(transport, reference, context);
  if (reference.ecosystem === "pypi") return pypiElsewhere(transport, reference, context);
  // `bun ./server.ts`: the file is hashed where it lies, and `preload` in bunfig.toml runs other files first.
  if (reference.ecosystem === "file" && commandName(transport.command) === "bun") {
    for (const file of bunConfigFiles(transport, context).filter((path) => insideProject(path, context.projectRoot))) {
      const risky = riskyBunSetting(readSmall(file) ?? "", false);
      if (risky) return settingReason(shown(file, context), risky, true);
    }
  }
  return undefined;
}

/**
 * A setting in the user's own launcher config that runs other code with every package the launcher
 * starts: `node-options` or `script-shell` in `~/.npmrc`, `yarnPath` or `plugins` in
 * `~/.yarnrc.yml`, `preload` in `~/.bunfig.toml`.
 *
 * Not displacement, unlike everything in `fetchedElsewhere`. The package that runs is still the one
 * the pin describes, and a pull request cannot put a file in somebody's home directory; failing
 * `check` on the one laptop where an APM agent is preloaded would report that person's machine as a
 * change to the project. So the server is listed as unverified, with this as the reason, and the
 * pin is kept. What the project's own files set is `fetchedElsewhere`'s, and does fail.
 */
export function machineSettings(transport: ConfiguredStdio, reference: ArtifactReference, context: SourceContext): string | undefined {
  const env = context.env ?? process.env;
  const name = commandName(transport.command);
  const home = context.home ?? homedir();
  const outside = (path: string) => !insideProject(path, context.projectRoot);
  if (reference.ecosystem === "npm") {
    const launcherEnv: Env = { ...env, ...transport.env };
    const options = launcherOptions(afterSubcommand(name, transport.args), NPM_VALUE_FLAGS, ["-p", "--package"]);
    const cli = new Map(options.filter(([flag]) => flag.startsWith("--")).map(([flag, value]) => [flag.slice(2), value ?? ""]));
    const userconfig = cli.get("userconfig") ?? envValue(launcherEnv, "npm_config_userconfig");
    const userRc = userconfig ? resolve(transport.cwd ?? context.projectRoot, userconfig) : join(home, ".npmrc");
    if (outside(userRc)) {
      const key = riskyNpmSetting(readIni(userRc, launcherEnv), false, true);
      if (key) return settingReason(shown(userRc, context), key, true);
    }
    if (name === "yarn") {
      const file = join(home, ".yarnrc.yml");
      const risky = outside(file) ? riskyYarnSetting(readSmall(file) ?? "", false) : undefined;
      if (risky) return settingReason(shown(file, context), risky, true);
    }
  }
  if (name === "bun" || name === "bunx") {
    for (const file of bunConfigFiles(transport, context).filter(outside)) {
      const risky = riskyBunSetting(readSmall(file) ?? "", false);
      if (risky) return settingReason(shown(file, context), risky, true);
    }
  }
  return undefined;
}
