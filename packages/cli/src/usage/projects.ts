/**
 * The servers a project's own committed config defines, for the folders a machine's agents worked
 * in: what a call to one of them is put to.
 *
 * These are the servers `mcp.lock` pins, so without them the control plane could compare every call
 * but the ones to the servers it holds approvals for. Only for a folder a session log says an MCP
 * tool was called in, only the one file each client reads there, and nothing is started. What is
 * read is the file as it stands now, not as it stood when the call was made: a call to a server its
 * project has since removed is counted as unmatched.
 *
 * Where each client looks, read in its own code:
 *
 * - Claude Code (2.1.325's bundle): `.mcp.json` in the folder the session started in and in every
 *   folder above it, the nearest one's definition of a name winning.
 * - Codex (0.180.0, `codex-rs/config/src/loader`): `.codex/config.toml` from the project's root, the
 *   nearest folder up that holds `.git`, down to the folder the session started in, the nearest
 *   winning; with no root, that folder's alone. Its own `CODEX_HOME` is the person's config, and is
 *   not read again as a project's.
 */
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describeServers, type DescribedServer } from "../config/described";
import { homePath, MAX_USER_CONFIG_BYTES, readConfigIfPresent } from "../config/discover";
import type { UsageClient, UsageProblem } from ".";

/** A server a project's config defines, and where. */
export interface ProjectServer extends DescribedServer {
  client: UsageClient;
  /** The config file, home written as `~`. */
  file: string;
  /** The folder that holds it, home written as `~`. */
  project: string;
}

const PROJECT_FILE: Readonly<Record<UsageClient, string>> = { "claude-code": ".mcp.json", codex: join(".codex", "config.toml") };

/**
 * Reads the project servers a session had by the folder it started in, each file once. A file that
 * is there and cannot be read is a problem, since every call to its servers is then unmatched; one
 * that is not there is the ordinary case and is not.
 */
export function projectServersReader(problems: UsageProblem[], codexHome: string): (client: UsageClient, folder: string) => Promise<Map<string, ProjectServer>> {
  const files = new Map<string, Promise<ProjectServer[]>>();
  const folders = new Map<string, Promise<Map<string, ProjectServer>>>();

  const readFile = (client: UsageClient, folder: string): Promise<ProjectServer[]> => {
    const path = join(folder, PROJECT_FILE[client]);
    const known = files.get(path);
    if (known) return known;
    const read = (async (): Promise<ProjectServer[]> => {
      const file = homePath(path);
      // Bounded by the folder: a checkout can commit a link to any file of its reader's.
      const config = await readConfigIfPresent(path, client, { projectRoot: folder, max: MAX_USER_CONFIG_BYTES });
      if (!config.present) return [];
      if (!config.ok) {
        problems.push({ file, reason: `${config.reason}, so calls to the servers it defines could not be put to them` });
        return [];
      }
      const project = homePath(folder);
      // An entry that cannot be described is the project's own reading's to report.
      const { servers } = describeServers(config.value, { client, file, scope: "project" });
      return servers.map((server) => ({ ...server, client, file, project }));
    })();
    files.set(path, read);
    return read;
  };

  const readFolder = async (client: UsageClient, folder: string): Promise<Map<string, ProjectServer>> => {
    const chain = client === "codex" ? (await codexFolders(folder)).filter((at) => resolve(at, ".codex") !== resolve(codexHome)) : upward(folder);
    const servers = new Map<string, ProjectServer>();
    // From the top down, so the nearest folder's definition of a name is the one kept.
    for (const at of chain.reverse()) for (const server of await readFile(client, at)) servers.set(server.name, server);
    return servers;
  };

  return (client, folder) => {
    const key = `${client}\u0000${folder}`;
    const known = folders.get(key);
    if (known) return known;
    const read = readFolder(client, folder);
    folders.set(key, read);
    return read;
  };
}

/** The folder and every one above it, nearest first. */
function upward(folder: string): string[] {
  const chain = [folder];
  for (let at = dirname(folder); at !== chain[chain.length - 1]; at = dirname(at)) chain.push(at);
  return chain;
}

/** The folder up to its project's root, nearest first, or the folder alone when nothing above it is one. */
async function codexFolders(folder: string): Promise<string[]> {
  const chain: string[] = [];
  for (const at of upward(folder)) {
    chain.push(at);
    // A file as well as a folder: a worktree's `.git` is one.
    if (await lstat(join(at, ".git")).then(() => true, () => false)) return chain;
  }
  return [folder];
}
