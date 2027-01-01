/**
 * What `stanchit device push` sends of the runtime hook's record: the reading's `hook`, daily counts
 * by folder, server, tool, decision and reason, in the shape `usage` has.
 *
 * The control plane replaces what it holds for the days a window covers. So a report has to carry
 * every count for each of its days, not only the lines written since the last one: a report at 10:00
 * with three calls today, then one at 11:00 with the two since, would leave two. The hook's lines
 * are moved out of `hook.jsonl` when a report takes them, as the contract asks, and what was reported
 * is kept as counts in `hook-sent.json` for as long as its days are in the window, to be sent again
 * with whatever the hook adds to them. A day that leaves the window leaves the file.
 *
 * Before a report, `hook.jsonl` is renamed out of the hook's way (`hook-<random>.sending.jsonl`), so
 * a line the hook appends while the report is on its way goes to a new file and is never dropped
 * with the ones that were sent. One a failed report leaves behind is sent with the next. Device
 * management runs one `device push` at a time; two at once could count a line twice.
 */
import { randomBytes } from "node:crypto";
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { stanchitHome } from "../lib/config-home";
import { writeOwnerOnly } from "../mcp/oauth";
import type { HookDecision, HookReason } from "./decide";
import { hookLogPath, readHookLine, type HookLine } from "./log";

/** One row of the reading's `hook`. */
export interface HookRow extends HookLine {
  count: number;
}

/** The reading's `hook`. */
export interface HookReport {
  /** UTC days, inclusive. */
  window: { from: string; to: string };
  rows: HookRow[];
}

/** UTC days counted back from today, today included, as `usage` counts them; the control plane takes at most 31. */
export const HOOK_DAYS = 7;
/** Rows in one reading; the control plane takes at most 5,000. */
export const MAX_HOOK_ROWS = 5_000;
/** Bytes of lines read in one run. */
const MAX_READ_BYTES = 64 * 1024 * 1024;

const DAY_MS = 86_400_000;
const SENDING = /^hook-[0-9a-f]{12}\.sending\.jsonl$/;

export function hookSentPath(): string {
  return join(stanchitHome(), "hook-sent.json");
}

/** What `device push` takes for a report, and what to settle once the control plane has it. */
export interface CollectedHook {
  report: HookReport;
  /** The renamed files the report's lines came from, removed once it is taken. */
  files: string[];
  problems: string[];
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(day: string, days: number): string {
  return utcDay(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
}

/** The lines of a file, each read back as the hook wrote it; what cannot be is skipped and counted. */
async function linesOf(path: string, budget: { bytes: number }): Promise<{ lines: HookLine[]; skipped: number; missing: boolean }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { lines: [], skipped: 0, missing: true };
    throw error;
  }
  budget.bytes -= text.length;
  const lines: HookLine[] = [];
  let skipped = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    let line: HookLine | undefined;
    try {
      line = readHookLine(JSON.parse(raw));
    } catch {
      line = undefined;
    }
    if (line === undefined) skipped += 1;
    else lines.push(line);
  }
  return { lines, skipped, missing: false };
}

interface Sent {
  rows: HookRow[];
  /** Renamed files whose lines are in `rows`: one left behind by a removal that failed is not counted again. */
  absorbed: string[];
}

async function readSent(): Promise<Sent | undefined> {
  let text: string;
  try {
    text = await readFile(hookSentPath(), "utf8");
  } catch {
    return undefined;
  }
  try {
    const held = JSON.parse(text) as { rows?: unknown; absorbed?: unknown };
    const rows = (Array.isArray(held.rows) ? held.rows : []).flatMap((row: unknown): HookRow[] => {
      const line = readHookLine(row);
      const count = (row as { count?: unknown }).count;
      return line !== undefined && typeof count === "number" && Number.isInteger(count) && count > 0 ? [{ ...line, count }] : [];
    });
    const absorbed = Array.isArray(held.absorbed) ? held.absorbed.filter((name): name is string => typeof name === "string") : [];
    return { rows, absorbed };
  } catch {
    return undefined;
  }
}

const rowKey = (row: HookLine): string => JSON.stringify([row.day, row.client, row.folder, row.server, row.tool, row.decision, row.reason]);

function byRow(a: HookRow, b: HookRow): number {
  const left = [a.day, a.folder ?? "", a.server, a.tool, a.decision, a.reason];
  const right = [b.day, b.folder ?? "", b.server, b.tool, b.decision, b.reason];
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return (left[index] as string) < (right[index] as string) ? -1 : 1;
  return 0;
}

/** The renamed files in the folder, oldest name first. */
async function sendingFiles(): Promise<string[]> {
  try {
    return (await readdir(stanchitHome())).filter((name) => SENDING.test(name)).sort();
  } catch {
    return [];
  }
}

/**
 * The counts for a report: what was reported for days still in the window, and every line the hook
 * has written since. Undefined when the hook has written nothing on this machine and nothing was
 * ever reported, so a reading from a machine without the hook carries no `hook`.
 */
export async function collectHookCounts(now: Date = new Date()): Promise<CollectedHook | { omitted: string } | undefined> {
  const problems: string[] = [];
  const home = stanchitHome();
  try {
    await rename(hookLogPath(), join(home, `hook-${randomBytes(6).toString("hex")}.sending.jsonl`));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") problems.push(`${hookLogPath()} could not be moved aside to be sent (${code ?? (error as Error).message}); its lines wait for the next run`);
  }
  const sent = await readSent();
  const files: string[] = [];
  const lines: HookLine[] = [];
  let skipped = 0;
  const budget = { bytes: MAX_READ_BYTES };
  for (const name of await sendingFiles()) {
    const path = join(home, name);
    if (sent?.absorbed.includes(name)) {
      // Counted in what was reported; its removal failed after that report.
      await rm(path, { force: true }).catch(() => {});
      continue;
    }
    if (budget.bytes <= 0) {
      problems.push(`more than ${MAX_READ_BYTES / 1024 / 1024} MiB of the hook's lines wait to be sent; the rest go with the next run`);
      break;
    }
    const read = await linesOf(path, budget).catch((error: unknown) => {
      problems.push(`${path} could not be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}); its lines wait for the next run`);
      return undefined;
    });
    if (read === undefined || read.missing) continue;
    files.push(name);
    lines.push(...read.lines);
    skipped += read.skipped;
  }
  if (sent === undefined && files.length === 0) return undefined;
  if (skipped > 0) problems.push(`${skipped} line(s) of the hook's record could not be read and were left out`);

  const to = utcDay(now.getTime());
  let from = addDays(to, -(HOOK_DAYS - 1));
  const counts = new Map<string, HookRow>();
  const add = (line: HookLine, count: number): void => {
    if (line.day < from || line.day > to) return;
    const key = rowKey(line);
    const row = counts.get(key);
    if (row) row.count += count;
    else counts.set(key, { ...line, count });
  };
  for (const row of sent?.rows ?? []) add(row, row.count);
  for (const line of lines) add(line, 1);

  // Whole days only, newest first, within the rows a reading may carry.
  const perDay = new Map<string, number>();
  for (const row of counts.values()) perDay.set(row.day, (perDay.get(row.day) ?? 0) + 1);
  let kept = 0;
  for (let day = to; day >= from; day = addDays(day, -1)) {
    const rows = perDay.get(day) ?? 0;
    if (kept + rows > MAX_HOOK_ROWS) {
      if (day === to) return { omitted: `the hook's decisions on ${to} alone make more than ${MAX_HOOK_ROWS.toLocaleString("en-US")} rows, as many as one reading carries` };
      from = addDays(day, 1);
      problems.push(`the hook's decisions since ${addDays(to, -(HOOK_DAYS - 1))} make more than ${MAX_HOOK_ROWS.toLocaleString("en-US")} rows, so only ${from} to ${to} was sent`);
      break;
    }
    kept += rows;
  }
  const rows = [...counts.values()].filter((row) => row.day >= from).sort(byRow);
  return { report: { window: { from, to }, rows }, files, problems };
}

/**
 * Once the control plane has taken a report: keeps what it carried, as the counts to send again for
 * its days, and removes the files its lines came from. A failure here costs nothing that was sent;
 * it is said, and the next run sends the same days again.
 */
export async function settleHookCounts(collected: CollectedHook): Promise<string | undefined> {
  try {
    await writeOwnerOnly(hookSentPath(), `${JSON.stringify({ window: collected.report.window, rows: collected.report.rows, absorbed: collected.files }, null, 2)}\n`);
  } catch (error) {
    return `the counts sent could not be kept in ${hookSentPath()} (${(error as Error).message}), so their lines are sent again next time`;
  }
  for (const name of collected.files) await rm(join(stanchitHome(), name), { force: true }).catch(() => {});
  return undefined;
}

/** The hook's lines not sent yet, by decision, for `device status`. */
export async function pendingHookLines(): Promise<{ total: number; byDecision: Map<HookDecision, number>; byReason: Map<HookReason, number>; days: Set<string> }> {
  const sent = await readSent();
  const byDecision = new Map<HookDecision, number>();
  const byReason = new Map<HookReason, number>();
  const days = new Set<string>();
  let total = 0;
  const budget = { bytes: MAX_READ_BYTES };
  const paths = [hookLogPath(), ...(await sendingFiles()).filter((name) => !sent?.absorbed.includes(name)).map((name) => join(stanchitHome(), name))];
  for (const path of paths) {
    const read = await linesOf(path, budget).catch(() => undefined);
    for (const line of read?.lines ?? []) {
      total += 1;
      byDecision.set(line.decision, (byDecision.get(line.decision) ?? 0) + 1);
      byReason.set(line.reason, (byReason.get(line.reason) ?? 0) + 1);
      days.add(line.day);
    }
  }
  return { total, byDecision, byReason, days };
}
