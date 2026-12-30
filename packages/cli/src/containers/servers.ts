/**
 * `--container`: the stdio servers a project's configs name, started in containers on this machine's
 * Docker instead of as this process's own children, and never on the machine instead.
 *
 * Why. A server started here runs as the job's user, and can read the environment of the process
 * that started it (`/proc/<ppid>/environ`), the step's token included; append to the files the CI
 * runner reads between steps; and leave a process behind for the steps after it. In a container it
 * has a process table, a filesystem and an environment of its own, and all of it ends with it.
 *
 * What a server is given: the variables its own config entry names, filled as they always are, with
 * the job's own credentials refused before they get here (`config/expand.ts`); the project's files,
 * read-only and without `.git`, when it has a use for them (`plan.ts`, `project.ts`); the release this
 * run pinned, installed and held to its hashes; a home and a `/tmp` of its own. It runs as `nobody`,
 * with no capability, no way to gain one and a read-only root, and is killed inside the container
 * when its time is up. No folder of this machine is mounted, nor the Docker socket, nor the runner's
 * files.
 *
 * It has the network (Docker's default bridge), since servers install from it and many answer only
 * with it. So it can send anywhere what it was given, and can reach what a container on this machine
 * reaches, which SECURITY.md lists.
 *
 * What lands in the lock is not touched: the transport, the provenance and the launch record are the
 * config's, read before anything starts, and only the process that answers is somewhere else.
 *
 * Any failure on the way (no Docker, an image that will not pull, a release that is not the one
 * pinned) throws, and the server is reported as not audited.
 */
import type { ConfiguredServer, ConfiguredStdio } from "../config/types";
import { refuseUnsendable, stderrForReason } from "../mcp/connect";
import { UnreachableServerError } from "../mcp/types";
import { resolverNpmRegistry } from "../lock/provenance";
import type { LockedLaunch, LockedProvenance } from "../lock/types";
import { CLIENT_FOLDER, confined, DockerRun, IMAGES, killedAfter, lastLine, noProxies, PROXY_VARIABLES, SANDBOX_USER, tmpfs, volumeMount, type Image, type Limits, type SandboxLabels } from "./docker";
import { PASSED_PREFIX, PLACES, planServer, type ContainerPlan, type Install } from "./plan";
import { projectTar } from "./project";
import { tarEnd, tarHeaders } from "./tar";

/*
 * More than a plugin's bundle gets: an install unpacks hundreds of packages, and a home in memory
 * counts against the memory. One CPU, since Docker refuses more than the machine has.
 */
const SERVER_LIMITS: Limits = { pids: 512, memory: "2g", cpus: "1" };

/** How long fetching and installing one server's release may take, apart from `--timeout`. */
export const INSTALL_SECONDS = 300;
/** How much longer than the audit waits for a server its container may live, for one left behind. */
const LIFETIME_MARGIN_SECONDS = 30;

/**
 * Variables an install is not given, though the server's config names them: those that load code into
 * the installer itself, before what it installs was checked, and the one that tells uv not to check.
 */
const NOT_FOR_INSTALL = /^(?:NODE_OPTIONS|NODE_PATH|LD_.*|PYTHON.*|BASH_ENV|ENV|UV_NO_VERIFY_HASHES)$/i;

/** The server's variables, for the container its release is installed in. */
export function installEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !NOT_FOR_INSTALL.test(name)));
}

/** The server's variables under names of this tool's, for the docker client's environment. */
export function passedEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.values(env).map((value, index) => [`${PASSED_PREFIX}${index}`, value]));
}

/**
 * The server's variables, for `docker run`, and the line of shell that gives them their names.
 *
 * Not `--env NAME=value`: a command line is read by every user of the machine, and these are often
 * credentials. Not `--env NAME` with the value in the client's environment under that name either: a
 * config would then set the `docker` client's own HOME, PATH, DOCKER_HOST or LD_PRELOAD, which run
 * code or change the daemon on the machine. So each travels under a name of this tool's, and the
 * container's shell exports it under its own before it becomes the server. Only checked names are
 * written into the line, never a value.
 */
export function namedInside(env: Readonly<Record<string, string>>, path?: string): { flags: string[]; script: string } {
  const names = Object.keys(env);
  const passed = names.map((_, index) => `${PASSED_PREFIX}${index}`);
  const unset = [...PROXY_VARIABLES, ...passed];
  const script = [
    `unset ${PROXY_VARIABLES.join(" ")}`,
    ...names.map((name, index) => `export ${name}="$${passed[index]!}"`),
    ...(passed.length > 0 ? [`unset ${unset.slice(PROXY_VARIABLES.length).join(" ")}`] : []),
    ...(path !== undefined ? [`export PATH="${path}:$PATH"`] : []),
    'exec "$@"',
  ].join("; ");
  return { flags: [...passed.flatMap((name) => ["--env", name]), ...noProxies()], script };
}

const command = (script: string, argv: readonly string[]): string[] => ["sh", "-c", script, "sh", ...argv];

/*
 * Installs an npm release into the tool's folder, run by the image's Node. What is on its command
 * line is a plan, as JSON, never part of this text.
 *
 * Scripts are off until the release has been checked. npm holds the tarball it unpacks to the
 * integrity the registry gives, and records that in its lockfile; that record is what is compared with
 * the pin. A registry that answered the audit with one release and this install with another is
 * caught there, before any line of either has run. Then the install scripts run, as `npx` runs
 * them. The last line says which program the package's own manifest names, chosen as npx chooses it.
 */
const NPM_INSTALL = [
  'const { spawnSync } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");',
  "const [tool, json] = process.argv.slice(1), plan = JSON.parse(json);",
  'const stop = (text) => { process.stderr.write("error: " + text + "\\n"); process.exit(3); };',
  'const npm = (args) => { const ran = spawnSync("npm", [...args, "--prefix", tool, "--no-audit", "--no-fund", "--no-update-notifier", "--loglevel=error"], { cwd: tool, stdio: ["ignore", 2, 2] }); if (ran.status !== 0) process.exit(ran.status || 1); };',
  'npm(["install", ...plan.options.filter((option) => option !== "--ignore-scripts"), "--ignore-scripts", ...plan.packages]);',
  'const held = JSON.parse(fs.readFileSync(path.join(tool, "package-lock.json"), "utf8")).packages["node_modules/" + plan.pinned.name] || {};',
  'const hashes = (text) => String(text || "").split(/\\s+/).filter(Boolean).map((hash) => hash.startsWith("sha1:") ? "sha1-" + Buffer.from(hash.slice(5), "hex").toString("base64") : hash);',
  "const same = held.version === plan.pinned.version && (plan.pinned.integrity === undefined || hashes(held.integrity).some((hash) => hashes(plan.pinned.integrity).includes(hash)));",
  'if (!same) stop("the registry served " + plan.pinned.name + "@" + held.version + " " + held.integrity + ", which is not the release that was checked, " + plan.pinned.version + " " + plan.pinned.integrity);',
  'const manifest = JSON.parse(fs.readFileSync(path.join(tool, "node_modules", plan.pinned.name, "package.json"), "utf8"));',
  'if (!plan.options.includes("--ignore-scripts")) npm(["rebuild"]);',
  'const bins = typeof manifest.bin === "string" ? { [plan.pinned.name.split("/").pop()]: manifest.bin } : manifest.bin || {}, names = Object.keys(bins), own = plan.pinned.name.split("/").pop();',
  "const bin = new Set(Object.values(bins)).size === 1 ? names[0] : names.find((name) => name === own);",
  'process.stdout.write("\\n" + JSON.stringify({ bin: bin || null }) + "\\n");',
].join("\n");

/*
 * Installs a PyPI release into an environment of its own, as `uvx` does. The requirements arrive on
 * standard input. The pinned one names every file of its release by hash, and uv unpacks or builds
 * none that is not one of them.
 */
const PYPI_INSTALL = 'tool=$1; python=$2; shift 2; uv venv --quiet ${python:+--python "$python"} "$tool/env" && uv pip install --quiet --python "$tool/env/bin/python" "$@" --requirements -';

/** The container a release is installed in: the network, a volume it can write to, and none of the project. */
export function installArgs(install: Install, volume: string, env: Readonly<Record<string, string>>, labels: SandboxLabels, options: { registry?: string; seconds?: number } = {}): string[] {
  const { flags, script } = namedInside(env);
  const { tool } = PLACES;
  const own: Record<string, string> =
    install.kind === "npm"
      ? { npm_config_cache: `${tool}/.npm`, ...(options.registry !== undefined ? { npm_config_registry: options.registry } : {}) }
      : // Compiled once here, since the server cannot write what Python compiles, and is often started twice.
        { UV_CACHE_DIR: `${tool}/.uv`, UV_PYTHON_INSTALL_DIR: `${tool}/python`, UV_COMPILE_BYTECODE: "1" };
  const argv =
    install.kind === "npm"
      ? ["node", "-e", NPM_INSTALL, tool, JSON.stringify({ packages: install.packages, options: install.options, pinned: install.pinned })]
      : ["sh", "-c", PYPI_INSTALL, "sh", tool, install.python ?? "", ...install.options];
  return [
    ...confined(labels, { network: "bridge", limits: SERVER_LIMITS }),
    "--user",
    SANDBOX_USER,
    ...volumeMount(volume, tool, { readonly: false }),
    ...tmpfs(PLACES.home),
    ...tmpfs("/tmp"),
    "--workdir",
    tool,
    "--env",
    `HOME=${PLACES.home}`,
    ...Object.entries(own).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    ...flags,
    ...killedAfter(options.seconds ?? INSTALL_SECONDS, IMAGES[install.kind === "npm" ? "node" : "python"], command(script, argv)),
  ];
}

/** What a server's container is given beside its plan. */
export interface ServerVolumes {
  /** The installed release, which it can read and not write. */
  tool?: string;
  /** The project's files, the same. */
  project?: string;
  /** Its home, when that is not in memory. */
  home?: string;
}

/** The container a server runs in. */
export function serverArgs(plan: ContainerPlan, volumes: ServerVolumes, labels: SandboxLabels, lifetimeSeconds: number): string[] {
  const { tool, home } = PLACES;
  const programs = plan.install === undefined ? undefined : plan.install.kind === "npm" ? `${tool}/node_modules/.bin` : `${tool}/env/bin`;
  const { flags, script } = namedInside(plan.env, programs);
  return [
    ...confined(labels, { network: "bridge", limits: SERVER_LIMITS }),
    "--user",
    SANDBOX_USER,
    ...(volumes.tool !== undefined ? volumeMount(volumes.tool, tool, { readonly: true }) : []),
    ...(volumes.home !== undefined ? volumeMount(volumes.home, home, { readonly: false }) : tmpfs(home)),
    ...tmpfs("/tmp"),
    // The project, or the same folder with nothing in it.
    ...(volumes.project !== undefined ? volumeMount(volumes.project, plan.project, { readonly: true }) : emptyFolder(plan.project)),
    "--workdir",
    plan.cwd,
    "--env",
    `HOME=${home}`,
    // `uv run` keeps the project's environment in the project, which it cannot write to here.
    ...(plan.image === "python" && plan.install === undefined ? ["--env", `UV_PROJECT_ENVIRONMENT=${home}/venv`] : []),
    ...flags,
    ...killedAfter(lifetimeSeconds, IMAGES[plan.image], command(script, [plan.command!, ...plan.args])),
  ];
}

/** An empty folder in memory. `--mount`, whose fields can be quoted, since the path is the project's. */
function emptyFolder(at: string): string[] {
  const field = `dst=${at}`;
  return ["--mount", ["type=tmpfs", /[",\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field, "tmpfs-size=67108864", "tmpfs-mode=1777"].join(",")];
}

/** The registry the pins were read from, for the install to ask too, without any credential in its address. */
export function installRegistry(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const url = new URL(resolverNpmRegistry(env));
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

export interface ContainerOptions {
  projectRoot: string;
  /** How long the audit waits for one server, which its container has to outlive. */
  timeoutMs: number;
  /** The job's environment: where Docker is and which npm registry was asked. None of it reaches a server. */
  env?: NodeJS.ProcessEnv;
  /** For tests. */
  owner?: string;
}

/** The containers one run starts its configured servers in. */
export class ServerContainers {
  private readonly docker: DockerRun;
  private readonly env: NodeJS.ProcessEnv;
  private daemon: Promise<string | undefined> | undefined;
  private project: Promise<{ ok: true; volume: string } | { ok: false; reason: string }> | undefined;

  constructor(private readonly options: ContainerOptions) {
    this.env = options.env ?? process.env;
    this.docker = new DockerRun({ env: this.env, what: "--container", lifetimeSeconds: INSTALL_SECONDS, ...(options.owner !== undefined ? { owner: options.owner } : {}) });
  }

  /** This run's label value, for tests that look for what it left. */
  get run(): string {
    return this.docker.labels.run;
  }

  /**
   * How to start this server in a container, once everything it needs is in place. Throws, naming why,
   * when it cannot be: it is then not started at all.
   */
  async transport(server: ConfiguredServer & { transport: ConfiguredStdio }, read: { provenance?: LockedProvenance; launch?: LockedLaunch }): Promise<ConfiguredStdio> {
    const stop = (reason: string): never => {
      throw new UnreachableServerError(server.name, `not started, since --container is set and ${reason}`);
    };
    refuseUnsendable(server);
    const planned = planServer(server.transport, { projectRoot: this.options.projectRoot, env: this.env, ...read });
    if (!planned.ok) return stop(planned.reason);
    const { plan } = planned;

    const unready = (await this.docker.available()) ?? (await (this.daemon ??= this.openDaemon())) ?? (await this.docker.image(plan.image)) ?? (plan.install?.kind === "npm" ? await this.docker.image("node") : undefined);
    if (unready !== undefined) return stop(unready);

    const volumes: ServerVolumes = {};
    if (plan.givesProject) {
      this.project ??= this.docker.volume(projectTar(this.options.projectRoot), plan.project, plan.image, "the project");
      const project = await this.project;
      if (!project.ok) return stop(project.reason);
      volumes.project = project.volume;
    }
    let started = plan;
    if (plan.install !== undefined) {
      volumes.tool = await this.writable(PLACES.tool, plan.image, stop);
      const program = await this.install(plan.install, volumes.tool, plan.env, stop);
      if (plan.command === undefined) started = { ...plan, command: program ?? stop("the package's manifest does not say which of its programs is the server") };
    }
    if (plan.home === "volume") volumes.home = await this.writable(PLACES.home, plan.image, stop);

    const lifetime = Math.ceil(this.options.timeoutMs / 1000) + LIFETIME_MARGIN_SECONDS;
    return {
      type: "stdio",
      command: "docker",
      args: serverArgs(started, volumes, this.docker.labels, lifetime),
      // The docker client's, on this machine: where its daemon is, and the server's values under names of this tool's.
      env: { ...this.docker.env, ...passedEnv(plan.env) },
      cwd: CLIENT_FOLDER,
    };
  }

  /**
   * Why no server may be started on this daemon: one reached over TCP without TLS, as a `docker:dind`
   * service with `DOCKER_TLS_CERTDIR` empty is. A container on its network can reach that port too,
   * and whoever reaches it can start a container that holds the machine. The socket such a server
   * is not given would be one connection away. Asked of the client, which knows its contexts.
   */
  private async openDaemon(): Promise<string | undefined> {
    const asked = await this.docker.docker(["context", "inspect", "--format", '{"host":{{json .Endpoints.docker.Host}},"tls":{{json .TLSMaterial}}}'], { timeoutMs: 20_000 });
    let answer: { host?: unknown; tls?: unknown } | undefined;
    try {
      answer = asked.code === 0 ? (JSON.parse(asked.stdout) as { host?: unknown; tls?: unknown }) : undefined;
    } catch {
      answer = undefined;
    }
    if (typeof answer?.host !== "string") return "where the Docker daemon is could not be read, so whether a server could reach it is not known";
    if (!/^(?:tcp|https?):/i.test(answer.host) || Object.keys((answer.tls as object | null) ?? {}).length > 0) return undefined;
    return `the Docker daemon at ${answer.host} takes commands without TLS, so a server in one of its containers could take the machine over through it; turn TLS on (DOCKER_TLS_VERIFY and DOCKER_CERT_PATH) or use a socket`;
  }

  /** A volume of this server's own, which `nobody` can write to. */
  private async writable(at: string, image: Image, stop: (reason: string) => never): Promise<string> {
    const made = await this.docker.volume(Buffer.concat([tarHeaders("./", "5", { mode: 0o1777 }), tarEnd()]), at, image, "an empty folder");
    return made.ok ? made.volume : stop(made.reason);
  }

  /** Installs a release, and answers with the program its manifest names, when it is asked for one. */
  private async install(install: Install, volume: string, env: Readonly<Record<string, string>>, stop: (reason: string) => never): Promise<string | undefined> {
    const given = installEnv(env);
    const registry = install.kind === "npm" ? installRegistry(this.env) : undefined;
    const ran = await this.docker.docker(installArgs(install, volume, given, this.docker.labels, registry !== undefined ? { registry } : {}), {
      ...(install.kind === "pypi" ? { input: Buffer.from(`${install.requirements.join("\n")}\n`, "utf8") } : {}),
      env: passedEnv(given),
      timeoutMs: (INSTALL_SECONDS + LIFETIME_MARGIN_SECONDS) * 1000,
    });
    // Killed inside the container, `timeout -s KILL` answers 137, as it does when the memory ran out.
    if (ran.code !== 0) {
      // uv says so on a line of its own under a general one, which is the only one a reason would keep.
      const mismatch = install.kind === "pypi" && /hash mismatch/i.test(ran.stderr) ? "what the index served is not one of the files of the release that was checked" : "";
      const said = mismatch || stderrForReason(ran.stderr).join("; ") || ran.error || (ran.code === 137 ? `it ran out of time (${INSTALL_SECONDS} s) or memory` : `exit ${ran.code ?? "unknown"}`);
      return stop(`its release could not be installed: ${said}`);
    }
    if (install.kind === "pypi") return undefined;
    try {
      const { bin } = JSON.parse(lastLine(ran.stdout)) as { bin?: unknown };
      return typeof bin === "string" && bin !== "" && !bin.includes("/") && !bin.startsWith("-") ? bin : undefined;
    } catch {
      return undefined;
    }
  }

  /** Removes everything this run made. Never throws. */
  async dispose(): Promise<void> {
    await this.docker.dispose().catch(() => {});
  }
}
