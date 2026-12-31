/**
 * The runtime hook's record on the machine: one line in `hook.jsonl` for each call it did not simply
 * allow, which `stanchit device push` counts and sends.
 *
 * A line holds the UTC day, the folder, the server's and the tool's names, the decision and why.
 * Never the time of the call and never an argument, as the session-log counts hold none: the record
 * says which tools were blocked, not what anybody asked them to do. Each line goes in one write to a
 * file opened for appending, so two sessions deciding at once cannot interleave their lines.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { stanchitHome } from "../lib/config-home";
import { hasControl } from "../lib/controls";
import { HOOK_DECISIONS, HOOK_REASONS, type HookDecision, type HookReason } from "./decide";

export interface HookLine {
  /** UTC, `YYYY-MM-DD`. */
  day: string;
  client: "claude-code";
  /**
   * Home written as `~`: the session's folder, or the project the server is kept for or defined in,
   * as `usage` rows carry it. Null for one the control plane would refuse (too long, or holding a
   * control character): the call is counted all the same, under no folder.
   */
  folder: string | null;
  server: string;
  tool: string;
  decision: HookDecision;
  reason: HookReason;
}

/** Where the hook appends its lines. */
export function hookLogPath(): string {
  return join(stanchitHome(), "hook.jsonl");
}

/** Past this the hook appends nothing more until `device push` has taken what is there: a machine nobody pushes from does not fill its disk. */
export const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/** The control plane's bounds on a row's names, as on a server's. */
export const MAX_NAME = 200;
export const MAX_FOLDER = 1_000;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const fits = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !hasControl(value);

/** A line as the control plane takes it, or undefined: a line it would refuse is never sent, and never written. */
export function readHookLine(value: unknown): HookLine | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { day, client, folder, server, tool, decision, reason } = value as Record<string, unknown>;
  if (typeof day !== "string" || !DAY.test(day) || !Number.isFinite(Date.parse(`${day}T00:00:00Z`))) return undefined;
  if (client !== "claude-code" || (folder !== null && folder !== undefined && !fits(folder, MAX_FOLDER)) || !fits(server, MAX_NAME) || !fits(tool, MAX_NAME)) return undefined;
  // Only the contract's values: the control plane refuses a whole report for one it does not know.
  if (!(HOOK_DECISIONS as readonly unknown[]).includes(decision) || !(HOOK_REASONS as readonly unknown[]).includes(reason)) return undefined;
  return { day, client, folder: folder ?? null, server, tool, decision: decision as HookDecision, reason: reason as HookReason };
}

const APPEND = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);

/**
 * Appends one line, and says why not when it could not. Synchronous, and it never throws: the
 * decision has already been made, and a record that cannot be kept must not change it.
 */
export function appendHookLine(line: HookLine, path: string = hookLogPath()): string | undefined {
  const checked = readHookLine({ ...line, folder: line.folder !== null && fits(line.folder, MAX_FOLDER) ? line.folder : null });
  if (checked === undefined) return "a name is empty, too long or holds a control character, or a decision or reason is not one the contract lists, so the control plane would refuse it";
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, APPEND, 0o600);
    try {
      if (fstatSync(fd).size >= MAX_PENDING_BYTES) return `${path} holds ${MAX_PENDING_BYTES / 1024 / 1024} MiB that stanchit device push has not sent`;
      writeSync(fd, `${JSON.stringify(checked)}\n`);
    } finally {
      closeSync(fd);
    }
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  }
}
