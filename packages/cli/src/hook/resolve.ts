/**
 * The server a Claude Code tool call went to, found as Claude Code found it for the session's folder,
 * and described as `stanchit device push` sends it: the same files, read the same way, through the
 * same `describeServers`, so the identity worked out from it is the one the control plane worked out
 * from the machine's report.
 *
 * Claude Code says which server and where its definition came from (`mcp_server`, from 2.1.274: its
 * name and `source`, `local`, `project`, `user`, `plugin`, `claudeai` and others). With that, only the
 * one scope is read. Without it, a server is put to the name Claude Code wrote into the tool's name,
 * by the servers it had for the folder, the one it keeps for the project in `~/.claude.json` over the
 * project's `.mcp.json` over the person's own, as Claude Code resolves a name in more than one scope.
 * A server from anywhere else (a plugin, a claude.ai connector, managed settings, `--mcp-config`) is
 * not in the files `device push` reads, so no identity can be worked out for it here.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describeServers } from "../config/described";
import { homePath, MAX_USER_CONFIG_BYTES, readConfigIfPresent } from "../config/discover";
import { hasControl } from "../lib/controls";
import type { LockedTransport } from "../lock/types";
import { codexHome } from "../usage/codex";
import { claudeCodeMatcher, claudeCodeName, claudeProjectOf } from "../usage/names";
import { projectServersReader } from "../usage/projects";

/** What Claude Code's `PreToolUse` input says of the call. */
export interface ClaudeCodeCall {
  toolName: string;
  /** The folder the session started in, absolute. */
  folder: string;
  /** `mcp_server`, when Claude Code sends it. */
  server?: { name: string; source: string };
}

/** A server as one scope defines it, and the folder a call to it is counted under. */
interface Candidate {
  transport: LockedTransport;
  /** Home written as `~`, as `usage` rows carry it: the session's folder, or the project the server is kept for or defined in. */
  folder: string;
}

export type Resolution =
  | { found: true; server: string; tool: string; folder: string; transport: LockedTransport }
  | { found: false; server: string | undefined; tool: string | undefined; folder: string };

const SCOPES = ["user", "project", "local"] as const;
type Scope = (typeof SCOPES)[number];

const CLAUDE_FILE = "~/.claude.json";

/** The servers each scope defines for the folder, by name, read only for the scopes asked for. */
async function scopes(folder: string, wanted: readonly Scope[]): Promise<Record<Scope, Map<string, Candidate>>> {
  const at = homePath(folder);
  const found: Record<Scope, Map<string, Candidate>> = { user: new Map(), project: new Map(), local: new Map() };
  if (wanted.includes("user") || wanted.includes("local")) {
    // As `device push` reads it: the file Claude Code keeps in the home directory, bounded as a person's own file is.
    const read = await readConfigIfPresent(join(homedir(), ".claude.json"), "claude-code", { max: MAX_USER_CONFIG_BYTES });
    if (read.present && read.ok) {
      if (wanted.includes("user")) {
        for (const server of describeServers(read.value, { client: "claude-code", file: CLAUDE_FILE, scope: "user" }).servers) found.user.set(server.name, { transport: server.transport, folder: at });
      }
      const projects = typeof read.value === "object" && read.value !== null ? (read.value as Record<string, unknown>)["projects"] : undefined;
      if (wanted.includes("local") && typeof projects === "object" && projects !== null) {
        const keys = new Map<string, string>();
        for (const key of Object.keys(projects)) keys.set(isAbsolute(key) ? homePath(key) : key, key);
        const project = claudeProjectOf([...keys.keys()].sort((a, b) => b.length - a.length), at);
        // `device push` sends no server of a project whose folder holds a control character, so it has no identity there.
        if (project !== undefined && !hasControl(project)) {
          const entry = (projects as Record<string, unknown>)[keys.get(project) as string];
          for (const server of describeServers(entry, { client: "claude-code", file: CLAUDE_FILE, scope: "local" }).servers) found.local.set(server.name, { transport: server.transport, folder: project });
        }
      }
    }
  }
  if (wanted.includes("project")) {
    // A file that cannot be read is a problem `device push` reports; here its servers are simply not found.
    for (const [name, server] of await projectServersReader([], codexHome())("claude-code", folder)) found.project.set(name, { transport: server.transport, folder: server.project });
  }
  return found;
}

/**
 * The server and tool a name means before any config is read, for the record: with Claude Code's
 * `mcp_server`, its name and what follows it in the tool's name; without, split at the first `__`.
 */
export function guessed(toolName: string, server: string | undefined): { server: string | undefined; tool: string | undefined } {
  if (server !== undefined) {
    const prefix = `mcp__${claudeCodeName(server)}__`;
    return { server, tool: toolName.startsWith(prefix) && toolName.length > prefix.length ? toolName.slice(prefix.length) : undefined };
  }
  const split = /^mcp__(.+?)__(.+)$/s.exec(toolName);
  return split ? { server: split[1], tool: split[2] } : { server: undefined, tool: undefined };
}

export async function resolveClaudeCodeServer(call: ClaudeCodeCall): Promise<Resolution> {
  const at = homePath(call.folder);
  const source = call.server?.source;
  const named = (SCOPES as readonly string[]).includes(source ?? "") ? (source as Scope) : undefined;
  // A source Claude Code names that `device push` does not read: nothing to work an identity out from.
  if (call.server !== undefined && named === undefined) return { found: false, ...guessed(call.toolName, call.server.name), folder: at };

  const defined = await scopes(call.folder, named === undefined ? SCOPES : [named]);
  if (call.server !== undefined && named !== undefined) {
    const name = call.server.name;
    const candidate = defined[named].get(name);
    const { tool } = guessed(call.toolName, name);
    if (candidate === undefined || tool === undefined) return { found: false, server: name, tool, folder: at };
    return { found: true, server: name, tool, folder: candidate.folder, transport: candidate.transport };
  }

  // The later scope stands for an earlier one of the same name, as in Claude Code.
  const servers = new Map<string, Candidate & { name: string }>();
  for (const scope of SCOPES) for (const [name, candidate] of defined[scope]) servers.set(name, { ...candidate, name });
  const matched = claudeCodeMatcher(servers)(call.toolName);
  if (matched === undefined) return { found: false, ...guessed(call.toolName, undefined), folder: at };
  return { found: true, server: matched.found.name, tool: matched.tool, folder: matched.found.folder, transport: matched.found.transport };
}
