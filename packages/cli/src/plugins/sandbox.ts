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
 * The images, what a container is denied, the label every container and volume carries and their
 * removal are shared with `--container` and are in `containers/docker.ts`.
 */
import { posix } from "node:path";
import { MARKETPLACE_ENTRY_FILE } from "@stanchit/core";
import type { ConfiguredStdio } from "../config/types";
import { CLIENT_FOLDER, confined, DockerRun, fillArgs, IMAGES, killedAfter, noProxies, SANDBOX_USER, tmpfs, volumeMount, type SandboxLabels } from "../containers/docker";
import { tarEnd, tarEntry } from "../containers/tar";
import { hashContent, sha256 } from "../lock/files";
import { isObject, type PluginClient } from "./clients";
import { insidePath, linkLands, type TreeEntry } from "./tree";

export { SANDBOX_LABEL, sandboxOwner, STALE_AFTER_MS, staleResources, type LabelledResource, type SandboxLabels } from "../containers/docker";

/** The two images a plugin's server is started on; see `IMAGES`, where each is pinned by digest. */
export const SANDBOX_IMAGES = { node: IMAGES.node, bun: IMAGES.bun } as const;
export type SandboxImage = keyof typeof SANDBOX_IMAGES;

/** How long one container may live at all, inside it. Longer than any audit of one server waits. */
export const SANDBOX_LIFETIME_SECONDS = 120;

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

export type PluginTar = { ok: true; tar: Buffer; paths: string[] } | { ok: false; reason: string };

/**
 * The plugin as a tar of exactly the files about to be pinned, or why it cannot be written.
 *
 * `files` is the plugin's file map as it is about to be pinned; `entries` are what was fetched, each
 * read again here and held to its hash. The set is exact: every pinned path, nothing more, and not
 * `marketplace-entry.json`, which is the marketplace's and not a file of the plugin. A file that
 * reads differently from its hash, a path the pin does not hold, a submodule (whose files were
 * never fetched), a link that leaves the plugin and a path that passes through a link are refused:
 * nothing is written, and nothing starts. Every file and folder is 0555, owned by root, with one
 * date: the lock pins content, not modes or times, so what runs depends only on content.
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
  for (const folder of [...folders].sort()) blocks.push(tarEntry(`${folder}/`, "5"));
  for (const path of [...seen.keys()].sort()) {
    const entry = seen.get(path)!;
    const pinned = files[path];
    switch (entry.kind) {
      case "submodule":
        return { ok: false, reason: `${path} is a git submodule, whose files were never fetched` };
      case "symlink": {
        if (linkLands(path, entry.target) === undefined) return { ok: false, reason: `${path} is a symbolic link to ${entry.target}, outside the plugin` };
        if (sha256(Buffer.from(`symlink ${entry.target}`, "utf8")) !== pinned) return { ok: false, reason: `${path} reads differently from its pin` };
        blocks.push(tarEntry(path, "2", undefined, entry.target));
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
        blocks.push(tarEntry(path, "0", bytes));
        break;
      }
    }
  }
  blocks.push(tarEnd());
  return { ok: true, tar: Buffer.concat(blocks), paths: [...seen.keys()].sort() };
}

/** The container that writes the plugin into its volume, from bytes already held to the pin. */
export function extractArgs(volume: string, image: SandboxImage, labels: SandboxLabels, lifetimeSeconds = SANDBOX_LIFETIME_SECONDS): string[] {
  return fillArgs(volume, CONTAINER_PATHS.plugin, image, labels, lifetimeSeconds);
}

/** The container one server runs in. */
export function runArgs(volume: string, launch: SandboxLaunch, labels: SandboxLabels, lifetimeSeconds = SANDBOX_LIFETIME_SECONDS): string[] {
  return [
    ...confined(labels),
    "--user",
    SANDBOX_USER,
    ...volumeMount(volume, CONTAINER_PATHS.plugin, { readonly: true }),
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
    ...killedAfter(lifetimeSeconds, SANDBOX_IMAGES[launch.image], [launch.command, ...launch.args]),
  ];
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

/** The sandbox on this machine's Docker. */
export class DockerSandbox implements Sandbox {
  readonly paths = CONTAINER_PATHS;
  private readonly docker: DockerRun;
  private readonly lifetimeSeconds: number;

  /** `owner` is set for tests; otherwise it is read from the config folder by `ready`, before anything is made. */
  constructor(options: { env?: NodeJS.ProcessEnv; lifetimeSeconds?: number; owner?: string } = {}) {
    this.lifetimeSeconds = options.lifetimeSeconds ?? SANDBOX_LIFETIME_SECONDS;
    this.docker = new DockerRun({
      env: options.env ?? process.env,
      what: "the plugin sandbox",
      lifetimeSeconds: this.lifetimeSeconds,
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
    });
  }

  /** This run's label value, for tests that look for what it left. */
  get run(): string {
    return this.docker.labels.run;
  }

  async ready(images: readonly SandboxImage[]): Promise<string | undefined> {
    const unavailable = await this.docker.available();
    if (unavailable !== undefined) return unavailable;
    for (const image of new Set(images)) {
      const unpulled = await this.docker.image(image);
      if (unpulled !== undefined) return unpulled;
    }
    return undefined;
  }

  async materialize(tar: Buffer, image: SandboxImage): Promise<{ ok: true; handle: string } | { ok: false; reason: string }> {
    const made = await this.docker.volume(tar, CONTAINER_PATHS.plugin, image, "the plugin");
    return made.ok ? { ok: true, handle: made.volume } : made;
  }

  transport(handle: string, launch: SandboxLaunch): ConfiguredStdio {
    // `env` and `cwd` are the docker client's, on this machine; nothing in it is passed into the container.
    return { type: "stdio", command: "docker", args: runArgs(handle, launch, this.docker.labels, this.lifetimeSeconds), env: { ...this.docker.env }, cwd: CLIENT_FOLDER };
  }

  async dispose(): Promise<void> {
    await this.docker.dispose();
  }
}
