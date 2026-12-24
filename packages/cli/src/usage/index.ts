/**
 * Which MCP tools a developer's agents called, counted from the session logs their clients keep on
 * the machine, for `stanchit device push`: for each UTC day, client, project folder, server and tool,
 * how many calls. Nothing else leaves a log: no prompt, argument, result or file content, and not the
 * time of a call. A record is parsed only for the name, id and day of each MCP tool call in it, and
 * dropped; neither what was sent nor the record `device status` prints can hold more than the counts.
 *
 * Claude Code only. Codex writes its sessions to `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, but
 * the rollouts this was checked against (Codex 0.148) held no MCP tool call, so how one is recorded
 * there could not be confirmed, and Codex is not read rather than read by a guess.
 *
 * Claude Code (2.1.325, checked on real logs) keeps one JSONL file per session in
 * `~/.claude/projects/<folder>/<session>.jsonl`, and one per subagent in
 * `<folder>/<session>/subagents/agent-<id>.jsonl`; `CLAUDE_CONFIG_DIR` moves `~/.claude`. Each line is a
 * record. The model's tool calls are `{"type":"assistant","timestamp":…,"cwd":…,"message":{"content":
 * [{"type":"tool_use","id":…,"name":…,"input":…}]}}`, and an MCP tool's name is
 * `mcp__<server>__<tool>`, each half written by `claudeCodeName`. Other record types repeat calls
 * (`api-request-blob` replays the conversation sent to the model) and are not counted.
 */
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { DeviceServer } from "../commands/device";
import { homePath } from "../config/discover";
import { hasControl } from "../lib/controls";

/** One day's calls to one tool, as the contract's `usage.rows` carries it. */
export interface UsageRow {
  /** The UTC day the calls happened, `YYYY-MM-DD`. */
  day: string;
  client: "claude-code";
  /** The folder the session ran in, home written as `~`; for a server kept for one project, that project. Null when the log does not say. */
  project: string | null;
  /** The server's name as the client's config names it. */
  server: string;
  /** The tool's name as the session log writes it. */
  tool: string;
  calls: number;
}

/** A log, or a folder of them, that could not be read in full. */
export interface UsageProblem {
  file: string;
  reason: string;
}

/** The contract's `usage` object. */
export interface DeviceUsage {
  /** UTC days, inclusive. The control plane replaces what it holds for these days with `rows`. */
  window: { from: string; to: string };
  rows: UsageRow[];
  /** Calls seen in the window that no server in this machine's configs accounts for: counted, never listed. */
  unmatched: number;
  problems: UsageProblem[];
}

/**
 * Either the counts, or why none could be sent. A window holds only days counted in full, since what
 * is sent for a day replaces what was sent for it before: a day cut short would undo an earlier count.
 * When not even today could be counted in full, nothing is sent rather than an empty window.
 */
export type UsageResult = { usage: DeviceUsage } | { omitted: string };

export interface UsageLimits {
  /** Days counted back from today, today included; the control plane takes at most 31. */
  days: number;
  /** Bytes of session logs read in one run. */
  maxBytes: number;
  /** A line longer than this is skipped unread, so one line never holds more than this in memory. */
  maxLine: number;
  /** Rows in one reading; the control plane takes at most 5,000. */
  maxRows: number;
  /** Problems in one reading; the control plane takes at most 50. */
  maxProblems: number;
}

export const USAGE_LIMITS: UsageLimits = {
  days: 7,
  // A heavy week on one laptop was 659 MiB across 95 files, the largest 321 MiB.
  maxBytes: 2 * 1024 ** 3,
  // The longest line in that week was 2.2 MiB (a replayed request); an assistant record is far shorter.
  maxLine: 8 * 1024 ** 2,
  maxRows: 5_000,
  maxProblems: 50,
};

/** Entries in one listed folder beyond which it is a problem rather than a read. */
const MAX_FOLDER_ENTRIES = 100_000;
/** How far into a session's log its folder is looked for, for its subagents. It is on the first few lines. */
const MAX_FIRST_CWD_BYTES = 4 * 1024 ** 2;
/** Server, tool and project text past which a row is not sent (the contract's text rules). */
const MAX_SERVER = 200;
const MAX_TOOL = 200;
const MAX_PROJECT = 1_024;

const DAY_MS = 86_400_000;
const CHUNK = 1024 * 1024;
const LF = 0x0a;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/*
 * Byte patterns a line must hold to be parsed at all: most lines are tool results, file snapshots
 * and replayed requests, megabytes some of them, and none of those is decoded. Claude Code writes
 * each record with `JSON.stringify`, so a key is always `"key":` with no space.
 */
const MCP_NAME = Buffer.from('"mcp__');
const TOOL_USE = Buffer.from('"tool_use"');
const CWD = Buffer.from('"cwd":"');

/** `STANCHIT_USAGE=off` (or `0`, `false`, `no`): read no session log, as `--no-usage`. */
export function usageOffByEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env["STANCHIT_USAGE"]?.trim().toLowerCase();
  return value === "off" || value === "0" || value === "false" || value === "no";
}

/**
 * How Claude Code writes a server's name into its tools' names (`Ln` in its bundle): every character
 * but ASCII letters, digits, `_` and `-` becomes `_`, and for a claude.ai connector (`claude.ai
 * Notion`) runs of `_` become one and none is left at either end. A plugin's server is named
 * `plugin:<plugin>:<server>`, so it is written `plugin_<plugin>_<server>`. The tool's own name is
 * written the same way, which is why a tool is sent as the log writes it.
 */
export function claudeCodeName(name: string): string {
  const written = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return name.startsWith("claude.ai ") ? written.replace(/_+/g, "_").replace(/^_|_$/g, "") : written;
}

/** Where Claude Code keeps its session logs: `~/.claude/projects`, and `$CLAUDE_CONFIG_DIR/projects` when that is set. */
export function claudeCodeLogFolders(env: Record<string, string | undefined> = process.env, home: string = homedir()): string[] {
  const folders = [join(home, ".claude", "projects")];
  const configured = env["CLAUDE_CONFIG_DIR"];
  // Only an absolute one: a relative one is relative to wherever Claude Code was started, which this cannot know.
  if (configured && isAbsolute(configured)) {
    const other = join(configured, "projects");
    if (resolve(other) !== resolve(folders[0] as string)) folders.push(other);
  }
  return folders;
}

/** What a device reading knows of Claude Code's servers, which is what a call is attributed by. */
export interface UsageConfigs {
  servers: Array<Pick<DeviceServer, "name" | "client" | "scope" | "project">>;
  /** Every project folder `~/.claude.json` keys, home written as `~`, with servers of its own or not. */
  claudeProjects: string[];
}

export interface UsageOptions {
  now?: Date;
  limits?: Partial<UsageLimits>;
  env?: Record<string, string | undefined>;
}

interface LogFile {
  path: string;
  size: number;
  mtimeMs: number;
  /** A subagent's log: its session's, whose folder it ran under. */
  session?: string;
}

interface Call {
  id: string | undefined;
  name: string;
  day: string;
}

/**
 * The last `days` UTC days of calls, recomputed whole from the logs on every run, so that a resend,
 * a lost record or two runs in a day never counts a call twice.
 */
export async function readDeviceUsage(configs: UsageConfigs, options: UsageOptions = {}): Promise<UsageResult> {
  const limits = { ...USAGE_LIMITS, ...options.limits };
  const to = utcDay((options.now ?? new Date()).getTime());
  const from = addDays(to, -(limits.days - 1));
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`) + DAY_MS;

  const problems: UsageProblem[] = [];
  const folders = claudeCodeLogFolders(options.env ?? process.env);
  const files: LogFile[] = [];
  for (const folder of folders) for (const file of await sessionLogs(folder, start, problems)) files.push(file);
  // Newest first: when the bytes run out, what is left unread is the oldest, and only whole days are sent.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const attribute = attributor(configs);
  const counts = new Map<string, UsageRow>();
  const unmatched = new Map<string, number>();
  const seen = new Set<string>();
  const sessionFolders = new Map<string, Promise<string | undefined>>();
  let budget = limits.maxBytes;
  let complete = from;

  for (const file of files) {
    if (file.size > budget) {
      /*
       * Every log with a call on a later day than this one's last change was changed later, so has
       * been read: those days are whole. This day, and every one before it, may not be.
       */
      complete = addDays(utcDay(file.mtimeMs), 1);
      if (complete <= to) {
        problems.push({
          file: homePath(folders[0] as string),
          reason: `the session logs changed since ${from} are larger than the ${bytes(limits.maxBytes)} one run reads, so only ${complete} to ${to} was counted`,
        });
      }
      break;
    }
    budget -= file.size;
    const read = await scanLog(file, start, end, limits.maxLine);
    if (read.problem) problems.push({ file: homePath(file.path), reason: read.problem });
    if (read.longLines > 0) {
      problems.push({ file: homePath(file.path), reason: `${read.longLines} line(s) longer than ${bytes(limits.maxLine)} were skipped unread` });
    }
    if (read.calls.length === 0) continue;
    /*
     * The servers a session has are those of the folder it was started in, which is the first `cwd`
     * its log records; a later record's is wherever its shell has since moved. A subagent has its
     * session's servers, wherever it runs (often a worktree), so its session's folder is the one.
     */
    let folder = read.cwd;
    if (file.session !== undefined) {
      const session = file.session;
      if (!sessionFolders.has(session)) sessionFolders.set(session, firstCwd(session, limits.maxLine));
      folder = (await sessionFolders.get(session)) ?? folder;
    }
    const at = folder !== undefined && isAbsolute(folder) ? homePath(folder) : undefined;
    for (const call of read.calls) {
      // The same call in two logs (a session forked or resumed into a new file) is one call.
      if (call.id !== undefined) {
        if (seen.has(call.id)) continue;
        seen.add(call.id);
      }
      const found = attribute(call.name, at);
      if (found === undefined || !fits(found.server, MAX_SERVER) || !fits(found.tool, MAX_TOOL) || (found.project !== null && !fits(found.project, MAX_PROJECT))) {
        unmatched.set(call.day, (unmatched.get(call.day) ?? 0) + 1);
        continue;
      }
      const key = JSON.stringify([call.day, found.project, found.server, found.tool]);
      const row = counts.get(key);
      if (row) row.calls += 1;
      else counts.set(key, { day: call.day, client: "claude-code", project: found.project, server: found.server, tool: found.tool, calls: 1 });
    }
  }

  if (complete > to) {
    return { omitted: `Claude Code's session logs changed on ${to} are larger than the ${bytes(limits.maxBytes)} one run reads, so no day could be counted in full` };
  }

  // Whole days only, newest first, within the rows a reading may carry.
  const perDay = new Map<string, number>();
  for (const row of counts.values()) perDay.set(row.day, (perDay.get(row.day) ?? 0) + 1);
  let kept = 0;
  for (let day = to; day >= complete; day = addDays(day, -1)) {
    const rows = perDay.get(day) ?? 0;
    if (kept + rows > limits.maxRows) {
      if (day === to) return { omitted: `the tool calls on ${to} alone make more than ${limits.maxRows.toLocaleString("en-US")} rows, as many as one reading carries` };
      complete = addDays(day, 1);
      problems.push({
        file: homePath(folders[0] as string),
        reason: `the tool calls since ${from} make more than ${limits.maxRows.toLocaleString("en-US")} rows, as many as one reading carries, so only ${complete} to ${to} was sent`,
      });
      break;
    }
    kept += rows;
  }

  const rows = [...counts.values()].filter((row) => row.day >= complete).sort(byRow);
  let left = 0;
  for (const [day, calls] of unmatched) if (day >= complete) left += calls;
  return { usage: { window: { from: complete, to }, rows, unmatched: left, problems: bounded(problems, limits.maxProblems, folders[0] as string) } };
}

/** Within the problems a reading carries: the first ones, and a count of the rest. */
function bounded(problems: UsageProblem[], max: number, folder: string): UsageProblem[] {
  if (problems.length <= max) return problems;
  const shown = problems.slice(0, max - 1);
  return [...shown, { file: homePath(folder), reason: `${problems.length - shown.length} more problems reading session logs are not listed` }];
}

function byRow(a: UsageRow, b: UsageRow): number {
  const left = [a.day, a.client, a.project ?? "", a.server, a.tool];
  const right = [b.day, b.client, b.project ?? "", b.server, b.tool];
  for (let index = 0; index < left.length; index++) {
    const x = left[index] as string;
    const y = right[index] as string;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Text the contract takes: not empty, single-line and printable, and within its bound. */
function fits(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max && !hasControl(value);
}

/**
 * Attributes a call by the servers Claude Code had for the session: those in `~/.claude.json` of the
 * person's own, and those it keeps for the session's project, the project being the folder it keys
 * that the session ran in or under (Claude Code keys a project by its repository's root). A project's
 * server takes the place of the person's own of the same name, as it does in Claude Code.
 *
 * A name is matched by its whole server prefix, the longest first, never split at its first `__`: a
 * tool's own name can hold `__` (a gateway's `stripe__charge` is `mcp__gateway__stripe__charge`). A
 * prefix two servers' names are written as is neither's, and a call that matches no server named in
 * these configs (a plugin's, a claude.ai connector, one in a project's `.mcp.json`, which the device
 * job does not read) is counted as unmatched.
 */
function attributor(configs: UsageConfigs): (name: string, folder: string | undefined) => { server: string; tool: string; project: string | null } | undefined {
  const own: string[] = [];
  const local = new Map<string, string[]>();
  for (const server of configs.servers) {
    if (server.client !== "claude-code") continue;
    if (server.scope === "user") own.push(server.name);
    else if (server.project !== undefined) local.set(server.project, [...(local.get(server.project) ?? []), server.name]);
  }
  const projects = [...new Set([...configs.claudeProjects, ...local.keys()])].sort((a, b) => b.length - a.length);
  const prefixes = new Map<string, Array<{ prefix: string; server: string | null; project: string | undefined }>>();

  const forProject = (project: string | undefined) => {
    const key = project ?? "";
    const cached = prefixes.get(key);
    if (cached) return cached;
    const written = new Map<string, { server: string; project: string | undefined } | null>();
    const add = (name: string, of: string | undefined) => {
      const at = claudeCodeName(name);
      const had = written.get(at);
      if (had === undefined || (had !== null && had.server === name)) written.set(at, { server: name, project: of });
      else written.set(at, null);
    };
    for (const name of own) add(name, undefined);
    for (const name of project === undefined ? [] : (local.get(project) ?? [])) add(name, project);
    const list = [...written].map(([at, target]) => ({ prefix: `mcp__${at}__`, server: target?.server ?? null, project: target?.project })).sort((a, b) => b.prefix.length - a.prefix.length);
    prefixes.set(key, list);
    return list;
  };

  return (name, folder) => {
    const project = folder === undefined ? undefined : projects.find((key) => folder === key || folder.startsWith(key.endsWith("/") ? key : `${key}/`));
    for (const candidate of forProject(project)) {
      if (name.length <= candidate.prefix.length || !name.startsWith(candidate.prefix)) continue;
      if (candidate.server === null) return undefined;
      // A project's server goes under its project, as the reading names it; one's own, under the folder the session ran in.
      return { server: candidate.server, tool: name.slice(candidate.prefix.length), project: candidate.project ?? folder ?? null };
    }
    return undefined;
  };
}

/**
 * The session logs under one of Claude Code's `projects` folders changed since `start`: a session's
 * log in each project's folder, and its subagents' in `<session>/subagents`. Nothing else is opened,
 * and no symbolic link is followed.
 */
async function sessionLogs(root: string, start: number, problems: UsageProblem[]): Promise<LogFile[]> {
  const found: LogFile[] = [];
  const consider = async (path: string, session?: string) => {
    let stats;
    try {
      stats = await lstat(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") problems.push({ file: homePath(path), reason: `could not be read (${code ?? (error as Error).message})` });
      return;
    }
    // A log last changed before the window holds nothing in it, and is not opened.
    if (!stats.isFile() || stats.mtimeMs < start) return;
    found.push({ path, size: stats.size, mtimeMs: stats.mtimeMs, ...(session === undefined ? {} : { session }) });
  };
  for (const project of await listed(root, problems)) {
    if (!project.isDirectory()) continue;
    const folder = join(root, project.name);
    for (const entry of await listed(folder, problems)) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) await consider(join(folder, entry.name));
      else if (entry.isDirectory()) {
        const session = join(folder, `${entry.name}.jsonl`);
        const subagents = join(folder, entry.name, "subagents");
        for (const agent of await listed(subagents, problems)) {
          if (agent.isFile() && agent.name.endsWith(".jsonl")) await consider(join(subagents, agent.name), session);
        }
      }
    }
  }
  return found;
}

async function listed(folder: string, problems: UsageProblem[]): Promise<Dirent[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") problems.push({ file: homePath(folder), reason: `could not be listed (${code ?? (error as Error).message})` });
    return [];
  }
  if (entries.length > MAX_FOLDER_ENTRIES) {
    problems.push({ file: homePath(folder), reason: `holds more than ${MAX_FOLDER_ENTRIES.toLocaleString("en-US")} entries, so it was not read` });
    return [];
  }
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** One log's MCP tool calls in the window, and the folder its session ran in. */
async function scanLog(file: LogFile, start: number, end: number, maxLine: number): Promise<{ calls: Call[]; cwd: string | undefined; longLines: number; problem?: string }> {
  const calls: Call[] = [];
  let cwd: string | undefined;
  const read = await eachLine(file.path, file.size, maxLine, (line) => {
    const named = line.includes(MCP_NAME) && line.includes(TOOL_USE);
    const placed = cwd === undefined && line.includes(CWD);
    if (!named && !placed) return true;
    let record: unknown;
    try {
      record = JSON.parse(line.toString("utf8"));
    } catch {
      // A line cut short (the session was still writing it) or otherwise not JSON: skipped.
      return true;
    }
    if (typeof record !== "object" || record === null) return true;
    const fields = record as Record<string, unknown>;
    if (cwd === undefined && typeof fields["cwd"] === "string") cwd = fields["cwd"];
    if (named) calls.push(...callsIn(fields, start, end));
    return true;
  });
  return { calls, cwd, longLines: read.longLines, ...(read.problem === undefined ? {} : { problem: read.problem }) };
}

/** The MCP tool calls an assistant record makes, by name, id and UTC day: nothing else of it is kept. */
function callsIn(record: Record<string, unknown>, start: number, end: number): Call[] {
  if (record["type"] !== "assistant") return [];
  const message = record["message"];
  const content = typeof message === "object" && message !== null ? (message as Record<string, unknown>)["content"] : undefined;
  if (!Array.isArray(content)) return [];
  const at = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : Number.NaN;
  if (!Number.isFinite(at) || at < start || at >= end) return [];
  const day = utcDay(at);
  const calls: Call[] = [];
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const use = item as Record<string, unknown>;
    if (use["type"] !== "tool_use" || typeof use["name"] !== "string" || !use["name"].startsWith("mcp__")) continue;
    calls.push({ id: typeof use["id"] === "string" ? use["id"] : undefined, name: use["name"], day });
  }
  return calls;
}

/** The first `cwd` a session's log records: the folder the session was started in. */
async function firstCwd(path: string, maxLine: number): Promise<string | undefined> {
  let cwd: string | undefined;
  await eachLine(path, MAX_FIRST_CWD_BYTES, maxLine, (line) => {
    if (!line.includes(CWD)) return true;
    try {
      const record = JSON.parse(line.toString("utf8")) as unknown;
      const value = typeof record === "object" && record !== null ? (record as Record<string, unknown>)["cwd"] : undefined;
      if (typeof value === "string") cwd = value;
    } catch {
      // Not JSON: the next line may say.
    }
    return cwd === undefined;
  });
  return cwd;
}

/**
 * Each line of the first `size` bytes of a regular file, as bytes, to `each` until it answers false.
 * The bytes are read in chunks and a line is held whole only when it is short enough; a longer one is
 * passed over to its end and counted. What `each` is handed is only good until it returns.
 */
async function eachLine(path: string, size: number, maxLine: number, each: (line: Buffer) => boolean): Promise<{ longLines: number; problem?: string }> {
  let handle: FileHandle;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { longLines: 0 };
    return { longLines: 0, problem: code === "ELOOP" ? "is a symbolic link, which is not followed" : `could not be read (${code ?? (error as Error).message})` };
  }
  let longLines = 0;
  try {
    if (!(await handle.stat()).isFile()) return { longLines: 0, problem: "is not a regular file" };
    const chunk = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = [];
    let held = 0;
    let skipping = false;
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK, size - position), position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const view = chunk.subarray(0, bytesRead);
      let from = 0;
      for (;;) {
        const end = view.indexOf(LF, from);
        if (end === -1) {
          if (!skipping) {
            if (held + (bytesRead - from) > maxLine) {
              skipping = true;
              longLines += 1;
              pending = [];
              held = 0;
            } else if (from < bytesRead) {
              // Copied: the chunk is read into again.
              pending.push(Buffer.from(view.subarray(from)));
              held += bytesRead - from;
            }
          }
          break;
        }
        if (skipping) skipping = false;
        else if (held + (end - from) > maxLine) longLines += 1;
        else {
          const piece = view.subarray(from, end);
          const line = held === 0 ? piece : Buffer.concat([...pending, piece], held + piece.length);
          if (!each(line)) return { longLines };
        }
        pending = [];
        held = 0;
        from = end + 1;
      }
    }
    // A last line with no line break after it: a session still writing, most likely.
    if (!skipping && held > 0) each(Buffer.concat(pending, held));
    return { longLines };
  } catch (error) {
    return { longLines, problem: `could not be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
  } finally {
    await handle.close().catch(() => {});
  }
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(day: string, days: number): string {
  return utcDay(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
}

function bytes(count: number): string {
  if (count >= 1024 ** 3 && count % 1024 ** 3 === 0) return `${count / 1024 ** 3} GiB`;
  if (count >= 1024 ** 2) return `${Math.round(count / 1024 ** 2)} MiB`;
  return `${count} bytes`;
}
