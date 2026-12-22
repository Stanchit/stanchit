/**
 * Starting a plugin's own MCP server in a container, to read its tools, without running it on this
 * machine.
 *
 * A server whose definition runs a file in the plugin (`node ${CLAUDE_PLUGIN_ROOT}/server.js`) is
 * pinned by the plugin's files, which pins its code and not the text that code hands the model: a
 * description changed inside a 1 MB minified bundle is `plugin.code.changed` for the bundle, and
 * nobody reads that diff. Started here, its tools are pinned like any server's, so a changed
 * description is `tool.description.changed` and the steering scan reads it.
 *
 * Only in `init` and `review`, with a person at the terminal and `CI` unset (`sandboxRefusal`), and
 * only on the files they are about to pin. `check` never starts plugin code: while the files match,
 * the pinned tools stand for them, and files that do not match must not run on a runner.
 *
 * What the container takes away, as the registry crawl's run phase does (`crawl/sandbox.ts`): the
 * network (`--network none`, and no install step: a server that needs packages fetched is not
 * measured), the host filesystem (no bind mount; a read-only root; the plugin in a Docker volume
 * mounted read-only; a tmpfs home, data folder, `/tmp` and an empty project folder), the host's
 * environment (no `--env` from this machine: only what the client itself would set and what the
 * plugin's definition sets), privileges (a non-root user, every capability dropped,
 * no-new-privileges), resources (pid, memory and CPU caps) and time (`timeout -s KILL` inside, under
 * an init process, so the container ends however the client went away). The daemon keeps no log
 * of what the server prints (`--log-driver none`).
 *
 * The plugin is written only into that volume, from bytes read again and checked against the
 * hashes about to be pinned (`pluginTar`), through a `tar -x` in a container of the same kind with
 * no network. Nothing of the plugin reaches this machine's disk. Two limits: the lock hashes text
 * with CRLF read as LF (`hashContent`), so "matches" means matches up to line endings, and the bytes
 * written are the ones fetched; and a server that picks a binary per platform is measured as Linux
 * on this machine's CPU.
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
import { join, posix } from "node:path";
import { MARKETPLACE_ENTRY_FILE } from "@stanchit/core";
import type { ConfiguredStdio } from "../config/types";
import { configHome } from "../lib/config-home";
import { hashContent, sha256 } from "../lock/files";
import { isObject, type PluginClient } from "./clients";
import { insidePath, linkLands, type TreeEntry } from "./tree";

/*
 * The two images, by the digest of each one's multi-platform index, so the same image runs on
 * amd64 and arm64 and a tag that moves cannot change what a server runs on. Read on 9 December
 * 2026 from Docker Hub with `docker buildx imagetools inspect <tag>`: `node:24.23.0-trixie-slim`
 * (and `node:24-trixie-slim`, the same index then; Node 24.23.0 on Debian 13, glibc, bash, GNU tar
 * and coreutils' `timeout`), and `oven/bun:1.4.5-slim` (and `oven/bun:1-slim`; Bun 1.4.5 on Debian
 * 13, the same tools). Both indexes list linux/amd64 and linux/arm64. The tag stays in front for
 * whoever reads a `docker ps`; Docker pulls by the digest. To raise one, inspect the new tag the
 * same way, and check it still has bash, GNU tar, `timeout` and a `nobody` user (65534).
 */
export const SANDBOX_IMAGES = {
  node: "node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143",
  bun: "oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643",
} as const;
export type SandboxImage = keyof typeof SANDBOX_IMAGES;

/** On every container and volume a sandbox makes, valued with the run. Nothing without it is ever removed. */
export const SANDBOX_LABEL = "stanchit.sandbox";
const PID_LABEL = `${SANDBOX_LABEL}.pid`;
const HOST_LABEL = `${SANDBOX_LABEL}.host`;
const OWNER_LABEL = `${SANDBOX_LABEL}.owner`;

/** How long one container may live at all, inside it. Longer than any audit of one server waits. */
export const SANDBOX_LIFETIME_SECONDS = 120;

/** `nobody` in both images: not root, and owning nothing in them. */
const SANDBOX_USER = "65534:65534";

/** Where a server finds its plugin, its data folder, its home and the project, as it sees them. */
export interface SandboxPaths {
  plugin: string;
  data: string;
  home: string;
  project: string;
  tmp: string;
}

export const CONTAINER_PATHS: SandboxPaths = { plugin: "/plugin", data: "/data", home: "/home/sandbox", project: "/project", tmp: "/tmp" };

/** One server's start, filled as its client fills its definition, with the sandbox's folders. */
export interface SandboxLaunch {
  image: SandboxImage;
  command: string;
  args: string[];
  /** The client's own variables and the definition's `env`, filled. Nothing from this machine. */
  env: Record<string, string>;
  cwd: string;
}

export type LaunchReading = { ok: true; launch: SandboxLaunch } | { ok: false; reason: string };

type Folder = keyof SandboxPaths;

/**
 * What each client puts in a plugin's server definition and its environment, and where it starts
 * the server, from each client's documentation and source as read for the plugin-servers work on
 * 8 December 2026:
 *
 * - Claude Code fills `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` and `${CLAUDE_PROJECT_DIR}`
 *   and exports all three. Where it starts a plugin's server is not documented; the session's
 *   folder, the project, is taken.
 * - Copilot CLI fills `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` (with `CLAUDE_PLUGIN_DATA` and
 *   `COPILOT_PLUGIN_DATA` as aliases), exports `PLUGIN_ROOT` and `COPILOT_PLUGIN_ROOT`, and starts
 *   the server in the plugin's folder. Whether it fills `${CLAUDE_PLUGIN_ROOT}` in a Claude-format
 *   `.mcp.json` is not documented; it is filled here, as the definition reader takes it for the
 *   plugin.
 * - Codex fills nothing in a plugin's definition and exports nothing of the plugin, so a
 *   `${CLAUDE_PLUGIN_ROOT}` stays as written and its reading fails here as it would in Codex. A
 *   relative `cwd` is the plugin's folder; otherwise it starts the server in the session's folder.
 *   (An Agent Plugins plugin's `${PLUGIN_ROOT}` is filled by Codex; the reader does not tell one
 *   apart, so it is left as written here too.)
 * - Devin fills `${CLAUDE_PLUGIN_ROOT}` (Claude layout), `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`,
 *   exports the last two, and starts the server in the plugin's folder.
 */
const CLIENTS: Readonly<Record<PluginClient, { fills: Record<string, Folder>; exports: Record<string, Folder>; cwd: Folder }>> = {
  "claude-code": {
    fills: { CLAUDE_PLUGIN_ROOT: "plugin", CLAUDE_PLUGIN_DATA: "data", CLAUDE_PROJECT_DIR: "project" },
    exports: { CLAUDE_PLUGIN_ROOT: "plugin", CLAUDE_PLUGIN_DATA: "data", CLAUDE_PROJECT_DIR: "project" },
    cwd: "project",
  },
  copilot: {
    fills: { PLUGIN_ROOT: "plugin", CLAUDE_PLUGIN_ROOT: "plugin", COPILOT_PLUGIN_ROOT: "plugin", PLUGIN_DATA: "data", CLAUDE_PLUGIN_DATA: "data", COPILOT_PLUGIN_DATA: "data" },
    exports: { PLUGIN_ROOT: "plugin", COPILOT_PLUGIN_ROOT: "plugin", PLUGIN_DATA: "data", CLAUDE_PLUGIN_DATA: "data", COPILOT_PLUGIN_DATA: "data" },
    cwd: "plugin",
  },
  codex: { fills: {}, exports: {}, cwd: "project" },
  devin: {
    fills: { CLAUDE_PLUGIN_ROOT: "plugin", PLUGIN_ROOT: "plugin", PLUGIN_DATA: "data" },
    exports: { PLUGIN_ROOT: "plugin", PLUGIN_DATA: "data" },
    cwd: "plugin",
  },
};

const PLACEHOLDER = /\$\{([^}]*)\}/g;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One value of a definition, filled as `client` fills it: its own variables become the sandbox's
 * folders, `${VAR:-default}` takes its default, and any other `${VAR}` is empty, since nothing from
 * this machine is passed in. A plugin's install-time setting, `${user_config.KEY}`, has no value
 * anybody here could give, so a definition naming one is not measured. Codex fills nothing.
 */
export function fillValue(text: string, client: PluginClient, paths: SandboxPaths): { ok: true; value: string } | { ok: false; reason: string } {
  const fills = CLIENTS[client].fills;
  if (client === "codex") return { ok: true, value: text };
  let refused: string | undefined;
  const value = text.replace(PLACEHOLDER, (match, body: string) => {
    if (body.startsWith("user_config.")) {
      refused ??= `it uses ${match}, a setting each user gives the plugin when installing it, which nothing here can supply`;
      return match;
    }
    const defaultAt = body.indexOf(":-");
    const name = defaultAt >= 0 ? body.slice(0, defaultAt) : body;
    const folder = Object.hasOwn(fills, name) ? fills[name] : undefined;
    if (folder !== undefined) return paths[folder];
    return defaultAt >= 0 ? body.slice(defaultAt + 2) : "";
  });
  return refused !== undefined ? { ok: false, reason: refused } : { ok: true, value };
}

/** Commands an image has, by name. A path is a file the plugin holds, run with the Node image's tools. */
const IMAGE_FOR: Readonly<Record<string, SandboxImage>> = { node: "node", nodejs: "node", bash: "node", sh: "node", dash: "node", bun: "bun" };

/** Which image runs a command, or why none does. */
export function imageFor(command: string, paths: SandboxPaths): { ok: true; image: SandboxImage } | { ok: false; reason: string } {
  if (command.includes("/")) {
    const name = posix.basename(command);
    if (Object.hasOwn(IMAGE_FOR, name)) return { ok: true, image: IMAGE_FOR[name]! };
    // A file in the plugin, by a path from its folder or under it: a script or a binary the plugin holds.
    if (command.startsWith(`${paths.plugin}/`) || !command.startsWith("/")) return { ok: true, image: "node" };
    return { ok: false, reason: `it runs ${command}, which is not in the plugin and is in no sandbox image` };
  }
  if (Object.hasOwn(IMAGE_FOR, command)) return { ok: true, image: IMAGE_FOR[command]! };
  return { ok: false, reason: `it runs \`${command}\`, and no sandbox image has it: the sandbox has Node (on Debian, with bash and sh) and Bun, and no network to install anything else` };
}

/** Whether `path` is one of the sandbox's folders or inside one. */
function insideFolders(path: string, paths: SandboxPaths): boolean {
  return Object.values(paths).some((folder) => path === folder || path.startsWith(`${folder}/`));
}

/**
 * How `client` starts the server `value` defines, in the sandbox, or why it is not measured. The
 * definition is the plugin's, so every value is filled as text and passed as one argument: nothing
 * reaches a shell here, and nothing from this machine is filled in.
 */
export function sandboxLaunch(client: PluginClient, value: unknown, paths: SandboxPaths = CONTAINER_PATHS): LaunchReading {
  if (!isObject(value)) return { ok: false, reason: "its definition is not an object" };
  if (typeof value["command"] !== "string" || value["command"] === "") return { ok: false, reason: "its definition has no command to start: it is not a server this sandbox can run" };
  if (value["envFile"] !== undefined) return { ok: false, reason: "it names an envFile, which is not read here" };
  const fill = (text: string) => fillValue(text, client, paths);

  const command = fill(value["command"]);
  if (!command.ok) return command;
  const rawArgs = value["args"] ?? [];
  if (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== "string")) return { ok: false, reason: "its args are not a list of strings" };
  const args: string[] = [];
  for (const arg of rawArgs as string[]) {
    const filled = fill(arg);
    if (!filled.ok) return filled;
    args.push(filled.value);
  }

  const env: Record<string, string> = {};
  for (const [name, folder] of Object.entries(CLIENTS[client].exports)) env[name] = paths[folder];
  const rawEnv = value["env"] ?? {};
  if (!isObject(rawEnv)) return { ok: false, reason: "its env is not an object" };
  for (const [name, raw] of Object.entries(rawEnv)) {
    if (!VARIABLE_NAME.test(name)) return { ok: false, reason: `its env sets ${JSON.stringify(name.slice(0, 80))}, which is not a variable's name` };
    if (typeof raw !== "string") return { ok: false, reason: `its env sets ${name} to something other than a string` };
    const filled = fill(raw);
    if (!filled.ok) return filled;
    Object.defineProperty(env, name, { value: filled.value, enumerable: true, writable: true, configurable: true });
  }
  // Ours: the server's home is the sandbox's, whatever the plugin says.
  env["HOME"] = paths.home;

  let cwd = paths[CLIENTS[client].cwd];
  const rawCwd = value["cwd"];
  if (rawCwd !== undefined) {
    if (typeof rawCwd !== "string") return { ok: false, reason: "its cwd is not a string" };
    const filled = fill(rawCwd);
    if (!filled.ok) return filled;
    const written = filled.value;
    if (written.startsWith("~")) return { ok: false, reason: `it runs in ${rawCwd}, in a home folder, which the sandbox does not have` };
    // Relative: the plugin's folder, to every client that says.
    const resolved = written.startsWith("/") ? posix.normalize(written) : posix.join(paths.plugin, written);
    if (!insideFolders(resolved, paths)) return { ok: false, reason: `it runs in ${rawCwd}, a folder outside the plugin and the project` };
    cwd = resolved;
  }

  const image = imageFor(command.value, paths);
  if (!image.ok) return image;
  return { ok: true, launch: { image: image.image, command: command.value, args, env, cwd } };
}

/*
 * A tar of the plugin, in ustar with POSIX extended headers for a name that does not fit, built in
 * memory from bytes checked against the pin. Every file and folder is 0555, owned by root, dated
 * 1 January 2000: the lock pins content, not modes or times, so what runs depends only on content.
 */
const BLOCK = 512;
const MODE = 0o555;
const MTIME = 946_684_800;

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function ascii(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text);
}

function header(name: string, type: "0" | "2" | "5" | "x", size: number, linkname = ""): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, "utf8");
  block.write(octal(type === "2" ? 0o777 : type === "x" ? 0o644 : MODE, 8), 100, "ascii");
  block.write(octal(0, 8), 108, "ascii");
  block.write(octal(0, 8), 116, "ascii");
  block.write(octal(size, 12), 124, "ascii");
  block.write(octal(MTIME, 12), 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(type, 156, "ascii");
  block.write(linkname, 157, 100, "utf8");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  block.write("root", 265, "ascii");
  block.write("root", 297, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

function padded(body: Buffer): Buffer[] {
  const rest = body.length % BLOCK;
  return rest === 0 ? [body] : [body, Buffer.alloc(BLOCK - rest)];
}

/** One POSIX extended record: its own length, counted with the digits that say it. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body, "utf8");
  let length = bodyLength + 1;
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength;
  return `${length}${body}`;
}

/** The blocks of one entry: an extended header first when its name or its link's target does not fit the ustar fields. */
function entryBlocks(name: string, type: "0" | "2" | "5", body: Buffer = Buffer.alloc(0), linkname = ""): Buffer[] {
  const blocks: Buffer[] = [];
  const long = Buffer.byteLength(name, "utf8") > 100 || !ascii(name);
  const longLink = Buffer.byteLength(linkname, "utf8") > 100 || !ascii(linkname);
  if (long || longLink) {
    const records = Buffer.from(`${long ? paxRecord("path", name) : ""}${longLink ? paxRecord("linkpath", linkname) : ""}`, "utf8");
    blocks.push(header("././@PaxHeader", "x", records.length), ...padded(records));
  }
  blocks.push(header(long ? name.replace(/[^\x20-\x7e]/g, "_").slice(-100) : name, type, body.length, longLink ? "" : linkname));
  if (body.length > 0) blocks.push(...padded(body));
  return blocks;
}

export type PluginTar = { ok: true; tar: Buffer; paths: string[] } | { ok: false; reason: string };

/**
 * The plugin as a tar of exactly the files about to be pinned, or why it cannot be written.
 *
 * `files` is the plugin's file map as it is about to be pinned; `entries` are what was fetched, each
 * read again here and held to its hash. The set is exact: every pinned path, nothing more, and not
 * `marketplace-entry.json`, which is the marketplace's and not a file of the plugin. A file that
 * reads differently from its hash, a path the pin does not hold, a submodule (whose files were
 * never fetched), a link that leaves the plugin and a path that passes through a link are refused:
 * nothing is written, and nothing starts.
 */
export async function pluginTar(entries: readonly TreeEntry[], files: Readonly<Record<string, string>>): Promise<PluginTar> {
  const expected = new Set(Object.keys(files).filter((path) => path !== MARKETPLACE_ENTRY_FILE));
  const seen = new Map<string, TreeEntry>();
  for (const entry of entries) {
    const path = insidePath(entry.path);
    if (path === undefined) return { ok: false, reason: `the plugin has an entry whose path leaves it: ${JSON.stringify(entry.path.slice(0, 200))}` };
    if (!expected.has(path)) return { ok: false, reason: `${path} is not one of the files pinned` };
    if (seen.has(path)) return { ok: false, reason: `the plugin has two entries named ${path}` };
    seen.set(path, entry);
  }
  for (const path of expected) if (!seen.has(path)) return { ok: false, reason: `${path} is pinned and was not fetched again` };

  const links = new Set([...seen].filter(([, entry]) => entry.kind === "symlink").map(([path]) => path));
  const folders = new Set<string>();
  for (const path of seen.keys()) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = parts.slice(0, depth).join("/");
      if (links.has(folder)) return { ok: false, reason: `${path} is reached through the symbolic link ${folder}` };
      folders.add(folder);
    }
  }

  const blocks: Buffer[] = [];
  for (const folder of [...folders].sort()) blocks.push(...entryBlocks(`${folder}/`, "5"));
  for (const path of [...seen.keys()].sort()) {
    const entry = seen.get(path)!;
    const pinned = files[path];
    switch (entry.kind) {
      case "submodule":
        return { ok: false, reason: `${path} is a git submodule, whose files were never fetched` };
      case "symlink": {
        if (linkLands(path, entry.target) === undefined) return { ok: false, reason: `${path} is a symbolic link to ${entry.target}, outside the plugin` };
        if (sha256(Buffer.from(`symlink ${entry.target}`, "utf8")) !== pinned) return { ok: false, reason: `${path} reads differently from its pin` };
        blocks.push(...entryBlocks(path, "2", undefined, entry.target));
        break;
      }
      case "file": {
        let bytes: Buffer;
        try {
          bytes = await entry.read();
        } catch {
          return { ok: false, reason: `${path} could not be read again` };
        }
        if (hashContent(bytes, path) !== pinned) return { ok: false, reason: `${path} reads differently from its pin` };
        blocks.push(...entryBlocks(path, "0", bytes));
        break;
      }
    }
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  return { ok: true, tar: Buffer.concat(blocks), paths: [...seen.keys()].sort() };
}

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
 * a password, and a server in the sandbox could put it in a tool description, which the lock then
 * pins and the repository publishes. So each is set, to nothing, unless the plugin's definition
 * sets it itself. The sandbox has no network for a proxy to serve anyway.
 */
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]);

function noProxies(set: Readonly<Record<string, string>> = {}): string[] {
  return PROXY_VARIABLES.filter((name) => !Object.hasOwn(set, name)).flatMap((name) => ["--env", `${name}=`]);
}

/** What every container here takes away. */
function confined(labels: SandboxLabels): string[] {
  return [
    "run",
    "--rm",
    "--interactive",
    // The image is pulled, by digest, before anything runs; a run never fetches one.
    "--pull",
    "never",
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "256",
    "--memory",
    "512m",
    "--cpus",
    "1",
    "--log-driver",
    "none",
    // An init process as PID 1, so the limit inside ends the container, not just its client.
    "--init",
    ...labelArgs(labels),
  ];
}

/** The container that writes the plugin into its volume: GNU tar from the image, reading the tar on its input. */
export function extractArgs(volume: string, image: SandboxImage, labels: SandboxLabels, lifetimeSeconds = SANDBOX_LIFETIME_SECONDS): string[] {
  return [
    ...confined(labels),
    /*
     * Root, which owns the new volume's folder, with one capability back: GNU tar run as root makes
     * each folder 0555 as it creates it, and writes into it after, which root without
     * DAC_OVERRIDE cannot. Nothing of the plugin's runs in this container, only the image's tar on
     * bytes already held to the pin.
     */
    "--cap-add",
    "DAC_OVERRIDE",
    "--user",
    "0:0",
    "--mount",
    `type=volume,src=${volume},dst=${CONTAINER_PATHS.plugin},volume-nocopy`,
    ...noProxies(),
    "--entrypoint",
    "timeout",
    SANDBOX_IMAGES[image],
    "-s",
    "KILL",
    String(lifetimeSeconds),
    "tar",
    "--extract",
    "--file=-",
    `--directory=${CONTAINER_PATHS.plugin}`,
    "--no-same-owner",
    "--same-permissions",
    "--touch",
    "--delay-directory-restore",
  ];
}

/** The container one server runs in. */
export function runArgs(volume: string, launch: SandboxLaunch, labels: SandboxLabels, lifetimeSeconds = SANDBOX_LIFETIME_SECONDS): string[] {
  const tmpfs = (path: string) => ["--tmpfs", `${path}:rw,exec,nosuid,nodev,size=256m,mode=1777`];
  return [
    ...confined(labels),
    "--user",
    SANDBOX_USER,
    "--mount",
    `type=volume,src=${volume},dst=${CONTAINER_PATHS.plugin},readonly,volume-nocopy`,
    ...tmpfs(CONTAINER_PATHS.data),
    ...tmpfs(CONTAINER_PATHS.home),
    ...tmpfs(CONTAINER_PATHS.tmp),
    ...tmpfs(CONTAINER_PATHS.project),
    "--workdir",
    launch.cwd,
    ...Object.entries(launch.env)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    ...noProxies(launch.env),
    "--entrypoint",
    "timeout",
    SANDBOX_IMAGES[launch.image],
    "-s",
    "KILL",
    String(lifetimeSeconds),
    launch.command,
    ...launch.args,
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

/**
 * Why plugin code is not started in a sandbox on this run, or nothing when it may be: only with a
 * person at the terminal, and never with `CI` set, where nobody is there to see what runs.
 */
export function sandboxRefusal(input: { env: NodeJS.ProcessEnv; interactive: boolean; wanted: boolean }): string | undefined {
  if (!input.wanted) return "--no-sandbox was given";
  const ci = input.env["CI"];
  if (ci !== undefined && ci !== "" && ci !== "false" && ci !== "0") return "CI is set, and plugin code is never started on a runner, where nobody watches it";
  if (!input.interactive) return "it is started only when a person runs init or review at a terminal, and this run has none";
  return undefined;
}

/**
 * Somewhere a plugin's servers can be started confined. `DockerSandbox` is the one there is; tests
 * give one of their own to exercise what the lock does with a measurement.
 */
export interface Sandbox {
  /** The folders a launch is filled with: where the server finds its plugin, data, home and project. */
  readonly paths: SandboxPaths;
  /** Nothing when servers can be started, else why not. Called once, before any plugin is written. */
  ready(images: readonly SandboxImage[]): Promise<string | undefined>;
  /** Writes one plugin from its checked tar, for its servers to read. A handle for `transport`, or why not. */
  materialize(tar: Buffer, image: SandboxImage): Promise<{ ok: true; handle: string } | { ok: false; reason: string }>;
  /** How to start one server, confined, as a stdio process the MCP client talks to. */
  transport(handle: string, launch: SandboxLaunch): ConfiguredStdio;
  /** Removes everything it made. Never throws. */
  dispose(): Promise<void>;
}

/** What the `docker` client may be told on this machine about where its daemon is: never passed into a container. */
const DOCKER_CLIENT_VARIABLES = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"];

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** The last line of what a command said, for a reason. */
function lastLine(text: string): string {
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

/** The sandbox on this machine's Docker. */
export class DockerSandbox implements Sandbox {
  readonly paths = CONTAINER_PATHS;
  private readonly labels: SandboxLabels;
  private readonly volumes: string[] = [];
  private readonly env: Record<string, string>;
  private readonly lifetimeSeconds: number;
  /** Whether `ready` ran, so a sandbox never used asks Docker nothing when it is disposed of. */
  private used = false;

  /** Set for tests; otherwise read from the config folder by `ready`, before anything is made. */
  private readonly owner: string | undefined;

  constructor(options: { env?: NodeJS.ProcessEnv; lifetimeSeconds?: number; owner?: string } = {}) {
    this.labels = { run: randomUUID(), pid: process.pid, host: hostname(), owner: "" };
    this.owner = options.owner;
    const env = options.env ?? process.env;
    this.env = Object.fromEntries(DOCKER_CLIENT_VARIABLES.flatMap((name) => (env[name] !== undefined ? [[name, env[name]!]] : [])));
    this.lifetimeSeconds = options.lifetimeSeconds ?? SANDBOX_LIFETIME_SECONDS;
  }

  /** This run's label value, for tests that look for what it left. */
  get run(): string {
    return this.labels.run;
  }

  private docker(args: readonly string[], options: { input?: Buffer; timeoutMs: number }): Promise<Ran> {
    return new Promise((resolve) => {
      const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...this.env } });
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
      if (options.input !== undefined) child.stdin.end(options.input);
      else child.stdin.end();
    });
  }

  async ready(images: readonly SandboxImage[]): Promise<string | undefined> {
    this.used = true;
    this.labels.owner = this.owner ?? (await sandboxOwner());
    const version = await this.docker(["version", "--format", "{{.Server.Os}}"], { timeoutMs: 20_000 });
    if (version.code !== 0) return `Docker is not available: ${version.error ?? (lastLine(version.stderr) || "the daemon did not answer")}`;
    const os = version.stdout.trim();
    if (os !== "linux") return `Docker here runs ${os || "unknown"} containers, and the sandbox needs Linux ones`;
    await this.removeStale();
    for (const image of new Set(images)) {
      const reference = SANDBOX_IMAGES[image];
      const present = await this.docker(["image", "inspect", "--format", "{{.Id}}", reference], { timeoutMs: 20_000 });
      if (present.code === 0) continue;
      process.stderr.write(`Pulling ${reference.slice(0, reference.indexOf("@"))} for the plugin sandbox...\n`);
      const pulled = await this.docker(["pull", "--quiet", reference], { timeoutMs: 600_000 });
      if (pulled.code !== 0) return `could not pull the sandbox image ${reference}: ${pulled.error ?? lastLine(pulled.stderr)}`;
    }
    return undefined;
  }

  async materialize(tar: Buffer, image: SandboxImage): Promise<{ ok: true; handle: string } | { ok: false; reason: string }> {
    const volume = `stanchit-sandbox-${randomUUID()}`;
    const created = await this.docker(["volume", "create", ...labelArgs(this.labels), volume], { timeoutMs: 30_000 });
    if (created.code !== 0) return { ok: false, reason: `could not create a Docker volume: ${created.error ?? lastLine(created.stderr)}` };
    this.volumes.push(volume);
    const written = await this.docker(extractArgs(volume, image, this.labels, this.lifetimeSeconds), { input: tar, timeoutMs: (this.lifetimeSeconds + 30) * 1000 });
    if (written.code !== 0) return { ok: false, reason: `could not write the plugin into the sandbox: ${written.error ?? lastLine(written.stderr)}` };
    return { ok: true, handle: volume };
  }

  transport(handle: string, launch: SandboxLaunch): ConfiguredStdio {
    // `env` is the docker client's, on this machine; nothing in it is passed into the container.
    return { type: "stdio", command: "docker", args: runArgs(handle, launch, this.labels, this.lifetimeSeconds), env: { ...this.env } };
  }

  async dispose(): Promise<void> {
    if (!this.used) return;
    const containers = await this.docker(["ps", "--all", "--quiet", "--filter", `label=${SANDBOX_LABEL}=${this.labels.run}`], { timeoutMs: 30_000 });
    const ids = containers.stdout.split(/\s+/).filter((id) => id !== "");
    if (ids.length > 0) await this.docker(["rm", "--force", ...ids], { timeoutMs: 60_000 });
    const listed = await this.docker(["volume", "ls", "--quiet", "--filter", `label=${SANDBOX_LABEL}=${this.labels.run}`], { timeoutMs: 30_000 });
    const volumes = [...new Set([...this.volumes, ...listed.stdout.split(/\s+/).filter((name) => name !== "")])];
    if (volumes.length > 0) await this.docker(["volume", "rm", "--force", ...volumes], { timeoutMs: 60_000 });
    this.volumes.length = 0;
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
