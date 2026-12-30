/**
 * How a stdio server a config names is started in a container (`--container`), or why it is not.
 *
 * Pure but for looking at what exists in the project: nothing here starts anything or asks Docker.
 * `containers/servers.ts` carries a plan out.
 *
 * Two kinds of start:
 *
 *   a release this run pinned    `npx foo`, `uvx foo`, `pipx run foo` and their cousins, where
 *                                provenance read the exact release and its hashes from the registry.
 *                                It is installed first, in a container of its own, by npm or uv
 *                                holding what they download to those hashes, and then started from
 *                                a volume it cannot write to. The launcher itself does not run: it
 *                                would ask the registry again, and could be answered differently.
 *
 *   anything else an image has   the command as the config writes it, in the image that has it: a file
 *                                of the project under `node` or `python`, `uv run`, a shell, and a
 *                                launcher whose package this run could not pin, which is started and
 *                                reported as unverified exactly as it is without a container.
 *
 * Everything else is refused, and so not audited: a program on this machine, a container the config
 * runs itself, a launcher no image has. There is no falling back to starting it on the machine,
 * since the server that most needs a container would be the one to arrange for that.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ConfiguredStdio } from "../config/types";
import { afterSubcommand, installedCopyIn, insideProject, launcherOptions, machineRegistry } from "../lock/source";
import { commandName, firstPositional, looksLikePath, NPM_VALUE_FLAGS, referenceOf, splitNpmSpec, splitPypiSpec, UV_VALUE_FLAGS } from "../lock/provenance";
import type { LockedLaunch, LockedProvenance } from "../lock/types";
import type { Image } from "./docker";

/** Where a server finds what is not the project's, in its container. */
export const PLACES = { tool: "/stanchit/tool", home: "/stanchit/home", emptyProject: "/project" } as const;

/** A release to install before the server is started, held to what this run pinned. */
export type Install =
  | {
      kind: "npm";
      /** What `npm install` is given: the pinned release by its exact version, and any other `--package`. */
      packages: string[];
      options: string[];
      pinned: { name: string; version: string; integrity?: string };
    }
  | {
      kind: "pypi";
      /** One requirement a line, as `uv pip install --requirements` reads them; the pinned one with its hashes. */
      requirements: string[];
      options: string[];
      python?: string;
    };

export interface ContainerPlan {
  image: Image;
  install?: Install;
  /** What is run. Absent when the installed package's own manifest says which of its programs it is. */
  command?: string;
  args: string[];
  /** The server's own variables, as its config entry gives them. */
  env: Record<string, string>;
  /** Where it starts. */
  cwd: string;
  /** Where the project is, or would be: the folder the server's paths are written against. */
  project: string;
  /** Whether it is given the project's files, read-only; otherwise that folder is empty. */
  givesProject: boolean;
  /** Its home: in memory, or a volume, for a launcher that fetches what it runs and is started twice. */
  home: "memory" | "volume";
}

export type PlanReading = { ok: true; plan: ContainerPlan } | { ok: false; reason: string };

export interface PlanInput {
  projectRoot: string;
  /** What this run found the server to run, and what else decides the code it loads. */
  provenance?: LockedProvenance;
  launch?: LockedLaunch;
  /** The job's environment: what it names of the job's own, and where its launchers fetch from. None of it is given to a server. */
  env?: NodeJS.ProcessEnv;
  /** For tests. */
  home?: string;
  platform?: NodeJS.Platform;
}

const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Interpreters and shells: they run what they are given, which is the project's. */
const INTERPRETERS: Readonly<Record<string, Image>> = { node: "node", nodejs: "node", bash: "node", sh: "node", python: "python", python3: "python" };
/** Launchers and package managers an image has, started as written when no release is pinned. */
const LAUNCHERS: Readonly<Record<string, Image>> = { npx: "node", npm: "node", bun: "bun", bunx: "bun", uv: "python", uvx: "python" };
/** Launchers no image has, whose package is installed all the same once its release is pinned. */
const INSTALLED_FOR = new Set(["pnpx", "pnpm", "yarn", "pipx"]);

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The names the values are handed to the container under; see `containers/servers.ts`. */
export const PASSED_PREFIX = "STANCHIT_SERVER_ENV_";

/*
 * Variables that say where things are on this machine, which has nothing of them in a container.
 * A config often sets PATH, for a client started from a desktop with a short one; given to the
 * container, it hid the image's own `node`. The container's own values stand in their place.
 */
const OF_THIS_MACHINE = new Set([
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TMPDIR", "TMP", "TEMP",
]);

/** The server's own variables, or why they cannot be given to a container. */
function serverEnv(env: Readonly<Record<string, string>>): { ok: true; env: Record<string, string> } | { ok: false; reason: string } {
  const given: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (OF_THIS_MACHINE.has(name.toUpperCase())) continue;
    // Named in a line of shell in the container, so a name that is not one is never written there.
    if (!VARIABLE_NAME.test(name) || name.startsWith(PASSED_PREFIX)) return refuse(`its env sets ${JSON.stringify(name.slice(0, 80))}, which cannot be given to a container as a variable's name`);
    Object.defineProperty(given, name, { value, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, env: given };
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Folders of the image a project's folder may not be mounted over, or inside of. */
const OF_THE_IMAGE = ["/bin", "/sbin", "/lib", "/lib64", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/local/bin", "/usr/local/lib", "/etc", "/proc", "/sys", "/dev", "/stanchit"];
/** What names a file or folder of the job's own, which a project's folder must not hold. */
const OF_THE_JOB = ["RUNNER_TEMP", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_OUTPUT", "GITHUB_STATE", "AGENT_TEMPDIRECTORY", "BASH_ENV"];

/**
 * Why the project's folder cannot be given to a container, or nothing when it can.
 *
 * It is found there at the path it has here, so a path the config was filled with
 * (`${workspaceFolder}/data`, a `--config` under `${CLAUDE_PROJECT_DIR}`) is right in both without
 * rewriting the server's arguments, which this tool cannot tell from text. A Windows path cannot be
 * one in a Linux container.
 */
export function projectRefusal(projectRoot: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "win32") return "it uses files of the project, whose Windows path cannot be given to a Linux container";
  const root = resolve(projectRoot);
  if (OF_THE_IMAGE.some((folder) => insideProject(folder, root) || insideProject(root, folder))) return `it uses files of the project, and ${root} is a folder the container has its own of`;
  const held = [["your home folder", homedir()] as const, ...OF_THE_JOB.flatMap((name) => (env[name] ? [[`the job's own files (${name})`, env[name]] as const] : []))].find(([, path]) => insideProject(real(path), real(root)));
  if (held !== undefined) return `it uses files of the project, and ${root} also holds ${held[0]}, which no server is given; run stanchit in the project's own folder`;
  return undefined;
}

/** Whether a value names something that is in the project: a path, or the value of `--flag=path`. */
function namesProjectFile(value: string, base: string, projectRoot: string): boolean {
  const candidates = [value, ...(value.includes("=") ? [value.slice(value.indexOf("=") + 1)] : [])];
  return candidates.some((candidate) => {
    if (candidate === "" || candidate.length > 4096 || candidate.includes("\0")) return false;
    const path = resolve(base, candidate);
    return insideProject(path, projectRoot) && existsSync(path);
  });
}

/** What an npm launcher may be told before the package and an install be told too, and what an install has no use for. */
const NPM_PASSED = new Set(["--ignore-scripts", "--legacy-peer-deps", "--force", "-f"]);
const NPM_UNNEEDED = new Set(["-y", "--yes", "-q", "--quiet", "-s", "--silent", "--verbose", "--prefer-online", "--prefer-offline", "--no-audit", "--no-fund", "--bun"]);

/** `npx foo`, `bunx foo`, `pnpm dlx foo`, `npm exec -- foo`, with the release this run pinned. */
function npmPlan(name: string, written: string[], provenance: LockedProvenance): { ok: true; install: Install; command?: string; args: string[] } | { ok: false; reason: string } {
  const args = afterSubcommand(name, written);
  const { positional, explicit, index } = firstPositional(args, NPM_VALUE_FLAGS, ["-p", "--package"]);
  if (positional === undefined || index === undefined) return refuse(`${name} is given no program to run`);
  const release = `${provenance.name}@${provenance.version!}`;
  const packages: string[] = [];
  const options: string[] = [];
  for (const [flag, value, as] of launcherOptions(args, NPM_VALUE_FLAGS, ["-p", "--package"])) {
    if (flag === "-p" || flag === "--package") {
      const spec = value === undefined ? undefined : splitNpmSpec(value);
      if (spec === undefined) return refuse(`${name} is given ${as} ${value ?? ""}, which is not a package by name`);
      // The one provenance read is the last, as `referenceOf` takes it.
      packages.push(value === explicit ? release : value!);
    } else if (NPM_PASSED.has(as)) options.push(as);
    else if (!NPM_UNNEEDED.has(as)) return refuse(`${name} is given ${as}, which an install in a container does not carry over`);
  }
  let rest = args.slice(index + 1);
  if (name === "npm" && args[index - 1] !== "--") {
    // `npm exec` reads options after the package as its own, up to `--`, where npx does not.
    const dashes = rest.indexOf("--");
    if ((dashes < 0 ? rest : rest.slice(0, dashes)).some((arg) => arg.startsWith("-"))) return refuse("npm exec is given options after the package and before `--`, which npm reads itself");
    if (dashes >= 0) rest = [...rest.slice(0, dashes), ...rest.slice(dashes + 1)];
  }
  const pinned = { name: provenance.name, version: provenance.version!, ...(provenance.integrity !== undefined ? { integrity: provenance.integrity } : {}) };
  if (explicit === undefined) return { ok: true, install: { kind: "npm", packages: [release], options, pinned }, args: rest };
  if (positional.includes("/") || positional.startsWith("-")) return refuse(`${name} is given ${positional} to run, which is not a program by name`);
  return { ok: true, install: { kind: "npm", packages, options, pinned }, command: positional, args: rest };
}

const PYPI_VALUES_PASSED = new Set(["--prerelease", "--resolution", "--exclude-newer", "--index-strategy", "--link-mode"]);
const PYPI_UNNEEDED = new Set(["-q", "--quiet", "-v", "--verbose", "--isolated", "--refresh", "--no-cache", "-n", "--no-progress", "--no-config"]);
const HASH = /^sha256:[0-9a-f]{64}$/;

/** `uvx foo`, `uv tool run foo`, `pipx run foo`, with the release this run pinned. */
function pypiPlan(name: string, written: string[], provenance: LockedProvenance): { ok: true; install: Install; command: string; args: string[] } | { ok: false; reason: string } {
  const args = afterSubcommand(name, written);
  const { positional, explicit, index } = firstPositional(args, UV_VALUE_FLAGS, ["--from", "--spec"]);
  if (positional === undefined || index === undefined) return refuse(`${name} is given no program to run`);
  /*
   * Every file of the release, as PyPI listed them when it was pinned: uv installs one of them, the
   * wheel for the image's platform or the source, and holds it to these before anything in it runs.
   */
  const hashes = [...new Set([...Object.values(provenance.files ?? {}), ...(provenance.integrity !== undefined ? [provenance.integrity] : [])])].filter((hash) => HASH.test(hash));
  if (hashes.length === 0) return refuse(`no hash of ${provenance.name} ${provenance.version!} is pinned, so what is installed could not be held to it`);
  // The extras asked for, which provenance leaves out: `foo[cli]==1.2.3`.
  const extras = /^[^[\s]+(\[[A-Za-z0-9,._\s-]*\])/.exec(explicit ?? positional)?.[1] ?? "";
  const requirements = [`${provenance.name}${extras}==${provenance.version!} ${hashes.map((hash) => `--hash=${hash}`).join(" ")}`];
  const options: string[] = [];
  let python: string | undefined;
  for (const [flag, value, as] of launcherOptions(args, UV_VALUE_FLAGS, ["--from", "--spec"])) {
    if (flag === "--from" || flag === "--spec") continue;
    if ((as === "-p" || as === "--python") && value !== undefined) python = value;
    else if (as === "--with" && value !== undefined) {
      const added = value.includes("[") ? [value] : value.split(",").map((each) => each.trim());
      if (added.some((each) => splitPypiSpec(each) === undefined || /[\r\n]|--/.test(each))) return refuse(`${name} is given --with ${value}, which is not a package by name`);
      requirements.push(...added);
    } else if (PYPI_VALUES_PASSED.has(as) && value !== undefined) options.push(as, value);
    else if (!PYPI_UNNEEDED.has(as)) return refuse(`${name} is given ${as}, which an install in a container does not carry over`);
  }
  // `uvx foo==1.2.3` runs the program `foo`; with `--from`, the program is named beside it.
  const command = explicit === undefined ? /^[A-Za-z0-9._-]+/.exec(positional)?.[0] : positional;
  if (command === undefined || command.includes("/") || command.startsWith("-")) return refuse(`${name} is given ${positional} to run, which is not a program by name`);
  return { ok: true, install: { kind: "pypi", requirements, options, ...(python !== undefined ? { python } : {}) }, command, args: args.slice(index + 1) };
}

/** How this server is started in a container, or why it is not started at all. */
export function planServer(transport: ConfiguredStdio, input: PlanInput): PlanReading {
  const { projectRoot, provenance, launch } = input;
  const root = resolve(projectRoot);
  const name = commandName(transport.command);
  const base = resolve(root, transport.cwd ?? ".");
  // Discovery anchors every server to a folder, the project's when its config names none; only one it names says anything.
  const folder = transport.asWritten !== undefined ? transport.asWritten.cwd : transport.cwd;

  if (name === "cmd") return refuse("it starts through `cmd`, Windows' own shell, which no image here has; name the command it runs instead");
  if (name === "docker" || name === "podman") {
    return refuse(`it is a \`${name}\` command, which starts a container on this machine with whatever its arguments give it; a server is given no Docker of its own`);
  }
  const known = Object.hasOwn(INTERPRETERS, name) || Object.hasOwn(LAUNCHERS, name) || INSTALLED_FOR.has(name);
  if (looksLikePath(transport.command) && (!known || insideProject(resolve(base, transport.command), root))) {
    // `/usr/local/bin/node` is the image's node there. `.venv/bin/python` is this machine's, linked from the project.
    return refuse(`it runs ${transport.command}, a program on this machine, which may not run in a Linux container and was not made for one`);
  }
  if (!known) return refuse(`it runs \`${transport.command}\`, and no image here has it: they have Node (with npx, npm, bash and sh), Bun, and Python with uv`);

  const env = serverEnv(transport.env);
  if (!env.ok) return env;

  if (!insideProject(base, root)) return refuse(`it starts in ${folder ?? base}, a folder outside the project, which no server is given`);
  const reference = referenceOf({ ...transport, cwd: base }, root);
  if (reference?.path !== undefined && !insideProject(reference.path, root)) return refuse(`it runs ${reference.path}, a file outside the project, which no server is given`);

  /*
   * The project's files are given only to a server that has a use for them: one that runs a file of
   * the project or a program that could, starts in a folder of it, or is told of something in it. A
   * pinned package from a registry that is told of nothing starts in the same folder, empty. With
   * the network it has, it could otherwise send a private repository's source to whoever published
   * it, which is the part of "a server can read what the job can" that is easy to close. One that
   * looks at the folder it starts in without being told lists what it lists in an empty one; the
   * difference is reported as a change, and a `cwd` in its config gives it the project.
   */
  const told = [...transport.args, ...Object.values(env.env)].some((value) => namesProjectFile(value, base, root));
  const wants = folder !== undefined || told || Object.keys(launch?.files ?? {}).length > 0;
  const start = (rest: Pick<ContainerPlan, "image" | "args" | "home"> & Partial<ContainerPlan>, givesProject: boolean): PlanReading => {
    const unmountable = projectRefusal(root, input.env, input.platform);
    if (givesProject && unmountable !== undefined) return refuse(unmountable);
    const project = unmountable === undefined ? root : PLACES.emptyProject;
    return { ok: true, plan: { env: env.env, project, givesProject, cwd: givesProject ? base : project, ...rest } };
  };
  const elsewhere = (...ecosystems: Array<"npm" | "pypi">): string | undefined => {
    const why = ecosystems.map((ecosystem) => machineRegistry(ecosystem, { env: input.env, home: input.home })).find((found) => found !== undefined);
    return why === undefined ? undefined : `${why}, and no server is given this machine's own configuration, so what it fetches could come from somewhere else in a container`;
  };

  const pinned = provenance !== undefined && reference !== undefined && provenance.ecosystem === reference.ecosystem && provenance.version !== undefined;
  // A registry's word, or the lock's, about to be written into what an installer reads.
  if (pinned && !/^[\w.!+-]+$/.test(provenance.version!)) return refuse(`the version pinned for ${provenance.name}, ${JSON.stringify(provenance.version)}, is not one`);
  if (pinned && provenance.ecosystem === "npm") {
    const read = npmPlan(name, transport.args, provenance);
    if (!read.ok) return read;
    const { install, command, args } = read;
    // The pinned release is held to its hash wherever it comes from; one named beside it is held to nothing.
    const why = install.kind === "npm" && install.packages.length > 1 ? elsewhere("npm") : undefined;
    if (why !== undefined) return refuse(why);
    // bunx starts a program under Bun when it asks for no other runtime; Bun's image answers for `node` too.
    return start({ image: name === "bunx" ? "bun" : "node", install, ...(command !== undefined ? { command } : {}), args, home: "memory" }, wants);
  }
  if (pinned && provenance.ecosystem === "pypi") {
    const read = pypiPlan(name, transport.args, provenance);
    if (!read.ok) return read;
    return start({ image: "python", install: read.install, command: read.command, args: read.args, home: "memory" }, wants);
  }
  if (INSTALLED_FOR.has(name)) return refuse(`it starts through \`${name}\`, which no image here has, and this run pinned no release to install in its place`);

  /*
   * As written, with the project: what it runs is the project's, or, for a launcher whose package is
   * not pinned, may be a copy installed there or be chosen by the launcher's config there. Whatever
   * can fetch is refused when this machine's own configuration, which a container is not given,
   * would have sent it to another registry; and so is a copy this machine has above the project.
   */
  const shell = name === "bash" || name === "sh";
  if (Object.hasOwn(INTERPRETERS, name) && !shell) return start({ image: INTERPRETERS[name]!, command: name, args: transport.args, home: "memory" }, true);
  const image = shell ? INTERPRETERS[name]! : LAUNCHERS[name]!;
  const why = shell ? elsewhere("npm", "pypi") : elsewhere(image === "python" ? "pypi" : "npm");
  if (why !== undefined) return refuse(why);
  const copy = reference?.ecosystem === "npm" ? installedCopyIn(transport, reference, { projectRoot: root }) : undefined;
  if (copy !== undefined && !insideProject(copy, root)) return refuse(`${name} runs the copy of ${reference!.name} installed in ${copy} here, which is outside the project, and no server is given it`);
  return start({ image, command: name, args: transport.args, home: "volume" }, true);
}
