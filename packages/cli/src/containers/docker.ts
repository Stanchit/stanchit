/**
 * What every container this tool starts on a machine's Docker shares: the images, by digest; what a
 * container is denied; the labels that say whose it is; and the client that makes, fills and
 * removes them.
 *
 * Two things start containers this way: the sandbox `init` and `review` read a plugin's own server in
 * (`plugins/sandbox.ts`), and `--container`, which starts the servers a config names in one
 * (`containers/servers.ts`). The registry crawl (`crawl/sandbox.ts`) has its own images and
 * volumes, and takes what a container is denied from here.
 *
 * Every container and volume carries the label `stanchit.sandbox`, with the run, the process, the
 * host and the owner that made it: a random id kept in this user's config folder, so two people on
 * one daemon, or two machines that share a hostname, never take each other's for their own. The
 * run removes its own when it ends; the next run removes any a killed process of the same owner
 * left (`staleResources`). Nothing without the label, or with another owner's, is touched.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { configHome } from "../lib/config-home";
import { isObject } from "../plugins/clients";

/*
 * The images, by the digest of each one's multi-platform index, so the same image runs on amd64 and
 * arm64 and a tag that moves cannot change what a server runs on. Read with `docker buildx
 * imagetools inspect <tag>`; every index lists linux/amd64 and linux/arm64. On 9 December 2026 from
 * Docker Hub: `node:24.23.0-trixie-slim` (and `node:24-trixie-slim`, the same index then; Node
 * 24.23.0 with npm 11.21.3 on Debian 13, glibc, bash, GNU tar and coreutils' `timeout`), and
 * `oven/bun:1.4.5-slim` (and `oven/bun:1-slim`; Bun 1.4.5 on Debian 13, the same tools). On 29
 * December 2026 from GitHub's registry: `ghcr.io/astral-sh/uv:0.14.0-python3.13-trixie-slim` (and
 * `:python3.13-trixie-slim`; uv 0.14.0 and Python 3.13.18 on Debian 13, the same tools). The tag
 * stays in front for whoever reads a `docker ps`; Docker pulls by the digest. To raise one, inspect
 * the new tag the same way, and check it still has sh, bash, GNU tar, `timeout` and a `nobody` user
 * (65534).
 */
export const IMAGES = {
  node: "node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143",
  bun: "oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643",
  python: "ghcr.io/astral-sh/uv:0.14.0-python3.13-trixie-slim@sha256:c6596cb2d83b5631eadfed47fc0e764ff04410627982464a773739d93a8a23a6",
} as const;
export type Image = keyof typeof IMAGES;

/** On every container and volume made here, valued with the run. Nothing without it is ever removed. */
export const SANDBOX_LABEL = "stanchit.sandbox";
const PID_LABEL = `${SANDBOX_LABEL}.pid`;
const HOST_LABEL = `${SANDBOX_LABEL}.host`;
const OWNER_LABEL = `${SANDBOX_LABEL}.owner`;

/** `nobody` in every image: not root, and owning nothing in them. */
export const SANDBOX_USER = "65534:65534";

/** The labels every container and volume of one run carries. */
export interface SandboxLabels {
  run: string;
  pid: number;
  host: string;
  /** Whose runs these are: see `sandboxOwner`. */
  owner: string;
}

function labelArgs(labels: SandboxLabels): string[] {
  return [
    "--label",
    `${SANDBOX_LABEL}=${labels.run}`,
    "--label",
    `${PID_LABEL}=${labels.pid}`,
    "--label",
    `${HOST_LABEL}=${labels.host}`,
    "--label",
    `${OWNER_LABEL}=${labels.owner}`,
  ];
}

/*
 * The proxy variables the `docker` client adds to every container from the `proxies` of its own
 * config (`~/.docker/config.json`), unless the run sets them. A proxy address there often carries
 * a password, and a server in a container could put it in a tool description, which the lock then
 * pins and the repository publishes. So each is set, to nothing, unless the server's own definition
 * sets it.
 */
export const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]);

export function noProxies(set: Readonly<Record<string, string>> = {}): string[] {
  return PROXY_VARIABLES.filter((name) => !Object.hasOwn(set, name)).flatMap((name) => ["--env", `${name}=`]);
}

/** How much of the machine one container may use. */
export interface Limits {
  pids: number;
  /** As Docker writes it: `512m`, `2g`. */
  memory: string;
  cpus: string;
}

/**
 * What no container this tool starts has, the crawl's included: a root filesystem it can write to, a
 * capability, a way to gain one, or more of the machine than `limits`. An init process is PID 1, so
 * a limit on its time ends the container and not just its client.
 */
export function hardened(limits: Limits): string[] {
  return [
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(limits.pids),
    "--memory",
    limits.memory,
    "--cpus",
    limits.cpus,
    "--init",
  ];
}

/** The image and what it runs, killed inside the container after `seconds`, however the client went away. */
export function killedAfter(seconds: number, image: string, command: readonly string[]): string[] {
  return ["--entrypoint", "timeout", image, "-s", "KILL", String(seconds), ...command];
}

/** What a container that only this tool's own code runs in, or a plugin's server, may use. */
export const SMALL: Limits = { pids: 256, memory: "512m", cpus: "1" };

/** `docker run`, up to the container's own mounts, variables and image. The network is `none` unless said otherwise. */
export function confined(labels: SandboxLabels, options: { network?: "none" | "bridge"; limits?: Limits } = {}): string[] {
  return [
    "run",
    "--rm",
    "--interactive",
    // The image is pulled, by digest, before anything runs; a run never fetches one.
    "--pull",
    "never",
    "--network",
    options.network ?? "none",
    ...hardened(options.limits ?? SMALL),
    // What the container prints is not kept by the daemon.
    "--log-driver",
    "none",
    ...labelArgs(labels),
  ];
}

/** A folder in memory, for `docker run`. */
export function tmpfs(path: string, size = "256m"): string[] {
  return ["--tmpfs", `${path}:rw,exec,nosuid,nodev,size=${size},mode=1777`];
}

/**
 * One `--mount` of a volume. Its fields are read as a line of CSV, so a path holding a comma or a
 * quote is quoted as CSV quotes one.
 */
export function volumeMount(volume: string, at: string, options: { readonly: boolean }): string[] {
  const field = (text: string) => (/[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
  return ["--mount", [`type=volume`, `src=${volume}`, field(`dst=${at}`), ...(options.readonly ? ["readonly"] : []), "volume-nocopy"].join(",")];
}

/** The container that fills a volume: GNU tar from the image, reading the tar on its input. */
export function fillArgs(volume: string, at: string, image: Image, labels: SandboxLabels, lifetimeSeconds: number): string[] {
  return [
    ...confined(labels),
    /*
     * Root, which owns the new volume's folder, with one capability back: GNU tar run as root makes
     * each folder 0555 as it creates it, and writes into it after, which root without
     * DAC_OVERRIDE cannot. Nothing of a server's runs in this container, only the image's tar.
     */
    "--cap-add",
    "DAC_OVERRIDE",
    "--user",
    "0:0",
    ...volumeMount(volume, at, { readonly: false }),
    ...noProxies(),
    ...killedAfter(lifetimeSeconds, IMAGES[image], [
      "tar",
      "--extract",
      "--file=-",
      `--directory=${at}`,
      "--no-same-owner",
      "--same-permissions",
      "--touch",
      "--delay-directory-restore",
    ]),
  ];
}

/** A container or volume the label marks, as `docker inspect` describes it. */
export interface LabelledResource {
  id: string;
  labels: Readonly<Record<string, string>>;
  created?: Date;
}

/** Older than this, anything labelled is a leftover, whoever made it: no run lasts this long. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * The labelled containers and volumes a run of this owner that ended without cleaning up left:
 * made on this host by a process that is no longer running, or made more than an hour ago by the
 * daemon's clock. Not one a live run on this host is still using, never one another owner made,
 * and never anything without the label.
 *
 * `now.time` is the daemon's, which stamped `created`: compared with this machine's clock, a client
 * running an hour ahead took every run on a shared daemon for a leftover. Without the daemon's time
 * nothing is removed for its age.
 */
export function staleResources(resources: readonly LabelledResource[], now: { host: string; owner: string; time: Date | undefined; alive: (pid: number) => boolean }): string[] {
  return resources
    .filter((resource) => {
      if (!Object.hasOwn(resource.labels, SANDBOX_LABEL)) return false;
      if (now.owner === "" || resource.labels[OWNER_LABEL] !== now.owner) return false;
      if (resource.created !== undefined && now.time !== undefined && now.time.getTime() - resource.created.getTime() > STALE_AFTER_MS) return true;
      const pid = Number(resource.labels[PID_LABEL]);
      return resource.labels[HOST_LABEL] === now.host && Number.isInteger(pid) && pid > 0 && !now.alive(pid);
    })
    .map((resource) => resource.id);
}

const OWNER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * This user's sandbox owner id: a random id kept in their config folder, made the first time. Not
 * the hostname or the user name, which two machines or two people on one daemon can share. When it
 * can be neither read nor kept, an id for this run alone, so this run removes nothing but its own.
 */
export async function sandboxOwner(folder = join(configHome(), "stanchit")): Promise<string> {
  const file = join(folder, "sandbox-owner");
  const read = async () => (await readFile(file, "utf8").catch(() => "")).trim();
  const held = await read();
  if (OWNER_ID.test(held)) return held;
  const made = randomUUID();
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(file, `${made}\n`, { mode: 0o600, flag: "wx" });
    return made;
  } catch {
    // Another run made it first, or it cannot be kept.
    const now = await read();
    return OWNER_ID.test(now) ? now : made;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What the `docker` client may be told on this machine about where its daemon is: never passed into a container. */
const DOCKER_CLIENT_VARIABLES = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_TLS"];

/*
 * Where the `docker` client is started: the folder Node is in, never the project's. On Windows a
 * command named without a path is looked for in the current folder before PATH, so a `docker.exe` or
 * `docker.cmd` committed to the project would run in place of Docker, on the machine.
 */
export const CLIENT_FOLDER = dirname(process.execPath);

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** The last line of what a command said, for a reason. */
export function lastLine(text: string): string {
  return (
    text
      .trim()
      .split("\n")
      .filter((line) => line.trim() !== "")
      .pop()
      ?.trim()
      .slice(0, 300) ?? ""
  );
}

/** How often a run asks Docker to remove what it made, and how much longer it waits before each time after the first: ten seconds in all. */
const REMOVAL_ATTEMPTS = 6;
const REMOVAL_WAIT_MS = 700;

/**
 * One run's use of this machine's Docker: finds out whether it can start Linux containers, pulls the
 * images, makes and fills volumes, and removes everything it made.
 */
export class DockerRun {
  readonly labels: SandboxLabels;
  /** The docker client's own variables, on this machine; nothing in it is passed into a container. */
  readonly env: Record<string, string>;
  private readonly volumes: string[] = [];
  private readonly pulls = new Map<Image, Promise<string | undefined>>();
  private checked: Promise<string | undefined> | undefined;

  /**
   * `owner`: set for tests; otherwise read from the config folder before anything is made. `what`:
   * what the images are for, said while one is pulled.
   */
  constructor(private readonly options: { env: NodeJS.ProcessEnv; what: string; lifetimeSeconds: number; owner?: string }) {
    this.labels = { run: randomUUID(), pid: process.pid, host: hostname(), owner: "" };
    this.env = Object.fromEntries(DOCKER_CLIENT_VARIABLES.flatMap((name) => (options.env[name] !== undefined ? [[name, options.env[name]!]] : [])));
  }

  /** Runs `docker`, and never throws. `env` reaches the client beside its own, for `--env NAME` to pass on. */
  docker(args: readonly string[], options: { input?: Buffer | AsyncIterable<Buffer>; env?: Record<string, string>; timeoutMs: number }): Promise<Ran> {
    return new Promise((resolve) => {
      const child = spawn("docker", args, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: CLIENT_FOLDER,
        env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...this.env, ...options.env },
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (ran: Ran) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ran);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done({ code: null, stdout, stderr, error: `did not finish within ${Math.round(options.timeoutMs / 1000)} s` });
      }, options.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = (stdout + chunk.toString("utf8")).slice(-1_000_000);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
      });
      child.on("error", (error: NodeJS.ErrnoException) => done({ code: null, stdout, stderr, error: error.code === "ENOENT" ? "there is no `docker` command on PATH" : error.message }));
      child.on("close", (code) => done({ code, stdout, stderr }));
      child.stdin.on("error", () => {});
      const { input } = options;
      if (input === undefined || Buffer.isBuffer(input)) {
        child.stdin.end(input);
        return;
      }
      const source = Readable.from(input);
      // What could not be read is not sent in part: the archive would end early and be taken for the whole.
      source.on("error", (error) => {
        child.kill("SIGKILL");
        done({ code: null, stdout, stderr, error: error.message });
      });
      source.pipe(child.stdin);
    });
  }

  /** Whether this machine's Docker starts Linux containers, or why not. Asked once, and leftovers are removed then. */
  available(): Promise<string | undefined> {
    this.checked ??= (async () => {
      this.labels.owner = this.options.owner ?? (await sandboxOwner());
      const version = await this.docker(["version", "--format", "{{.Server.Os}}"], { timeoutMs: 20_000 });
      if (version.code !== 0) return `Docker is not available: ${version.error ?? (lastLine(version.stderr) || "the daemon did not answer")}`;
      const os = version.stdout.trim();
      if (os !== "linux") return `Docker here runs ${os || "unknown"} containers, and the sandbox needs Linux ones`;
      await this.removeStale();
      return undefined;
    })();
    return this.checked;
  }

  /** Whether an image is here, pulled by its digest when it was not, or why not. */
  image(image: Image): Promise<string | undefined> {
    const held = this.pulls.get(image);
    if (held !== undefined) return held;
    const pull = (async () => {
      const reference = IMAGES[image];
      const present = await this.docker(["image", "inspect", "--format", "{{.Id}}", reference], { timeoutMs: 20_000 });
      if (present.code === 0) return undefined;
      process.stderr.write(`Pulling ${reference.slice(0, reference.indexOf("@"))} for ${this.options.what}...\n`);
      const pulled = await this.docker(["pull", "--quiet", reference], { timeoutMs: 600_000 });
      return pulled.code === 0 ? undefined : `could not pull the sandbox image ${reference}: ${pulled.error ?? lastLine(pulled.stderr)}`;
    })();
    this.pulls.set(image, pull);
    return pull;
  }

  /** A new volume holding what the tar holds, unpacked where it will be mounted. `what` names it in a reason. */
  async volume(tar: Buffer | AsyncIterable<Buffer>, at: string, image: Image, what: string): Promise<{ ok: true; volume: string } | { ok: false; reason: string }> {
    const volume = `stanchit-sandbox-${randomUUID()}`;
    const created = await this.docker(["volume", "create", ...labelArgs(this.labels), volume], { timeoutMs: 30_000 });
    if (created.code !== 0) return { ok: false, reason: `could not create a Docker volume: ${created.error ?? lastLine(created.stderr)}` };
    this.volumes.push(volume);
    const { lifetimeSeconds } = this.options;
    const written = await this.docker(fillArgs(volume, at, image, this.labels, lifetimeSeconds), { input: tar, timeoutMs: (lifetimeSeconds + 30) * 1000 });
    if (written.code !== 0) return { ok: false, reason: `could not write ${what} into the sandbox: ${written.error ?? lastLine(written.stderr)}` };
    return { ok: true, volume };
  }

  /**
   * Removes everything this run made. Asks Docker nothing when it was never used. Never throws.
   *
   * More than once when it has to: a container that has just ended is being removed by Docker itself
   * (`--rm`), which refuses to be asked again while it is, and until it has finished the volumes the
   * container had are in use and refused too. Asked once, a busy daemon kept a volume, and in it a copy
   * of the project, until the next run.
   */
  async dispose(): Promise<void> {
    if (this.checked === undefined) return;
    await this.checked;
    for (let attempt = 0; attempt < REMOVAL_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, REMOVAL_WAIT_MS * attempt));
      const containers = await this.mine("container");
      if (containers.length > 0) await this.docker(["rm", "--force", ...containers], { timeoutMs: 60_000 });
      const volumes = await this.mine("volume");
      if (volumes.length === 0 && containers.length === 0) break;
      if (volumes.length > 0) await this.docker(["volume", "rm", "--force", ...volumes], { timeoutMs: 60_000 });
    }
    this.volumes.length = 0;
  }

  /** What Docker still has of this run's, with any volume it made and has not listed. */
  private async mine(kind: "container" | "volume"): Promise<string[]> {
    const listed = await this.docker([...(kind === "container" ? ["ps", "--all"] : ["volume", "ls"]), "--quiet", "--filter", `label=${SANDBOX_LABEL}=${this.labels.run}`], { timeoutMs: 30_000 });
    const names = listed.stdout.split(/\s+/).filter((name) => name !== "");
    // Only when Docker did not say: an answer without a volume is that it is gone.
    return kind === "volume" && listed.code !== 0 ? [...this.volumes] : names;
  }

  /** What a run killed before it could clean up left behind: see `staleResources`. Best effort. */
  private async removeStale(): Promise<void> {
    const now = { host: this.labels.host, owner: this.labels.owner, time: await this.daemonTime(), alive: processAlive };
    const containers = await this.inspect("container");
    const stale = staleResources(containers, now);
    if (stale.length > 0) await this.docker(["rm", "--force", ...stale], { timeoutMs: 60_000 });
    const volumes = staleResources(await this.inspect("volume"), now);
    if (volumes.length > 0) await this.docker(["volume", "rm", "--force", ...volumes], { timeoutMs: 60_000 });
  }

  /** The daemon's clock, which stamps what it makes, or nothing when it does not say. */
  private async daemonTime(): Promise<Date | undefined> {
    const info = await this.docker(["system", "info", "--format", "{{json .SystemTime}}"], { timeoutMs: 20_000 });
    if (info.code !== 0) return undefined;
    try {
      const time = new Date(JSON.parse(info.stdout) as string);
      return Number.isNaN(time.getTime()) ? undefined : time;
    } catch {
      return undefined;
    }
  }

  private async inspect(kind: "container" | "volume"): Promise<LabelledResource[]> {
    const listed = await this.docker(kind === "container" ? ["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${SANDBOX_LABEL}`] : ["volume", "ls", "--quiet", "--filter", `label=${SANDBOX_LABEL}`], {
      timeoutMs: 30_000,
    });
    const ids = listed.stdout.split(/\s+/).filter((id) => id !== "");
    if (listed.code !== 0 || ids.length === 0) return [];
    const inspected = await this.docker(kind === "container" ? ["container", "inspect", ...ids] : ["volume", "inspect", ...ids], { timeoutMs: 30_000 });
    if (inspected.code !== 0) return [];
    try {
      const parsed = JSON.parse(inspected.stdout) as unknown[];
      return parsed.flatMap((item): LabelledResource[] => {
        if (!isObject(item)) return [];
        const id = kind === "container" ? item["Id"] : item["Name"];
        const labels = kind === "container" ? (isObject(item["Config"]) ? item["Config"]["Labels"] : undefined) : item["Labels"];
        const created = kind === "container" ? item["Created"] : item["CreatedAt"];
        if (typeof id !== "string" || !isObject(labels)) return [];
        const date = typeof created === "string" ? new Date(created) : undefined;
        return [{ id, labels: Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === "string")), ...(date && !Number.isNaN(date.getTime()) ? { created: date } : {}) }];
      });
    } catch {
      return [];
    }
  }
}
