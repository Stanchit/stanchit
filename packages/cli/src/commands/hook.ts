/**
 * `stanchit hook claude-code`: Claude Code's `PreToolUse` hook, run before every MCP tool call on a
 * developer's machine. It denies a call the organization's policy does not allow, from the list
 * `stanchit device push` keeps on the machine, and records what it did not simply allow.
 *
 * Nothing of a control plane is in the call's path: the hook reads files on the machine (the list,
 * and the MCP configs Claude Code reads) and decides. If the control plane is down, it decides from
 * the list it last received; with no list, or one too old, it does what the organization chose for a
 * call it cannot decide, and with no list at all it allows. Like `run --enforce`, it is a local exception to "not a proxy", and opt-in.
 *
 * Claude Code's hook protocol (code.claude.com/docs/en/hooks, read 31 December 2026): the call
 * arrives on stdin as JSON (`tool_name`, `tool_input`, `cwd`, and for an MCP tool from 2.1.274
 * `mcp_server`, its `name` and `source`). Exiting 0 with nothing on stdout leaves the call to Claude
 * Code's own permission flow; exiting 0 with
 * `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
 * "permissionDecisionReason":"..."}}` prevents it, and the reason is shown to Claude. `"allow"` is
 * never written: it would skip the permission prompt, and approving a call is not this hook's to do.
 * Exit 2 blocks, and any other code is a failure Claude Code lets the call through on (on Windows
 * without Git Bash it blocks instead), so the hook exits 0 on every decision, and its own error,
 * an unreadable input or a run past its deadline is a call it cannot decide, never a crash.
 */
import { writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { serverIdentity } from "@stanchit/core/lock/identity";
import { redactTransport } from "@stanchit/core/lock/normalize";
import { homePath } from "../config/discover";
import { cantDecide, decide, denyReason, type Verdict } from "../hook/decide";
import { appendHookLine, type HookLine } from "../hook/log";
import { hookSettingsOf, isStale, MAX_POLICY_BYTES, policyPath, readRuntimePolicy, type HookSettings, type RuntimePolicy } from "../hook/policy";
import { guessed, resolveClaudeCodeServer } from "../hook/resolve";

/** Well inside the 10 seconds the managed setting gives it: a hook Claude Code cancels decides nothing. */
export const HOOK_DEADLINE_MS = 3_000;
/** An MCP tool's arguments can be large; past this the input is not read, and the call is one the hook cannot decide. */
const MAX_INPUT_BYTES = 32 * 1024 * 1024;

/** What the hook does with one call: what goes to stdout, and the line it records. */
export interface HookRun {
  /** The deny, as Claude Code reads one; undefined to leave the call to Claude Code. */
  output: string | undefined;
  line: HookLine | undefined;
}

export interface HookContext {
  now: Date;
  env: Record<string, string | undefined>;
  /** Where the session's folder is taken from when neither Claude Code's variable nor its input says. */
  cwd: string;
  deadlineMs: number;
}

type Loaded = { kind: "absent" } | { kind: "unreadable"; settings: HookSettings | undefined } | { kind: "list"; policy: RuntimePolicy };

/** The list `device push` keeps, or why there is none to decide from. */
async function loadPolicy(): Promise<Loaded> {
  let text: string;
  try {
    text = await readFile(policyPath(), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable", settings: undefined };
  }
  if (text.length > MAX_POLICY_BYTES) return { kind: "unreadable", settings: undefined };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unreadable", settings: undefined };
  }
  const policy = readRuntimePolicy(value);
  // A list this version cannot read still says what the organization wants done when it cannot decide.
  return "problem" in policy ? { kind: "unreadable", settings: hookSettingsOf(value) } : { kind: "list", policy };
}

const settingsOf = (loaded: Loaded | undefined): HookSettings | undefined =>
  loaded?.kind === "list" ? loaded.policy.hook : loaded?.kind === "unreadable" ? loaded.settings : undefined;

async function readInput(input: AsyncIterable<Buffer | string> | Iterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw new Error("the input is larger than the hook reads");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/**
 * Decides one call from Claude Code's input. Never throws, and never takes longer than the deadline:
 * what has not been decided by then is a call it cannot decide.
 */
export async function claudeCodeHook(input: AsyncIterable<Buffer | string> | Iterable<Buffer | string>, context: HookContext): Promise<HookRun> {
  let loaded: Loaded | undefined;
  // What is known of the call so far, for the record of one decided at the deadline.
  let call: { server: string | undefined; tool: string | undefined; folder: string } | undefined;
  let staleAfterHours: number | undefined;

  const finish = (verdict: Verdict | undefined): HookRun => {
    if (verdict === undefined) return { output: undefined, line: undefined };
    const output = verdict.deny
      ? JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: denyReason(verdict, call?.server, call?.tool, { staleAfterHours }) },
        })
      : undefined;
    const line =
      verdict.record !== undefined && call?.server !== undefined && call.tool !== undefined
        ? { day: context.now.toISOString().slice(0, 10), client: "claude-code" as const, folder: call.folder, server: call.server, tool: call.tool, ...verdict.record }
        : undefined;
    return { output, line };
  };

  // Read beside the input; a call that cannot be read still waits for it, to do what the list says.
  const policy = loadPolicy().then((value) => (loaded = value));
  const work = async (): Promise<Verdict | undefined> => {
    const text = await readInput(input);
    const event = record(JSON.parse(text));
    const toolName = event?.["tool_name"];
    if (event === undefined || typeof toolName !== "string") throw new Error("not a PreToolUse input");
    // Only MCP tools: anything else is left alone at once.
    if (!toolName.startsWith("mcp__")) return undefined;

    // The folder the session started in, whose servers it has, wherever its shell has moved since.
    const started = context.env["CLAUDE_PROJECT_DIR"];
    const cwd = event["cwd"];
    const folder = started !== undefined && isAbsolute(started) ? started : typeof cwd === "string" && isAbsolute(cwd) ? cwd : context.cwd;
    const named = record(event["mcp_server"]);
    const server = typeof named?.["name"] === "string" && typeof named["source"] === "string" ? { name: named["name"], source: named["source"] } : undefined;
    call = { ...guessed(toolName, server?.name), folder: homePath(folder) };

    const list = await policy;
    if (list.kind === "absent") return cantDecide(undefined, "no-list");
    if (list.kind === "unreadable") return cantDecide(list.settings, "error");
    staleAfterHours = list.policy.staleAfterHours;
    if (isStale(list.policy, context.now)) return cantDecide(list.policy.hook, "stale-list");

    const found = await resolveClaudeCodeServer({ toolName, folder, ...(server === undefined ? {} : { server }) });
    call = { server: found.server, tool: found.tool, folder: found.folder };
    if (!found.found) return cantDecide(list.policy.hook, "unknown-server");
    // As the control plane keys the transport `device push` sent: redacted again, then identified.
    const { key } = serverIdentity(redactTransport(found.transport));
    return decide(list.policy, key, found.tool);
  };

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<Verdict>((resolve) => {
    timer = setTimeout(() => resolve(cantDecide(settingsOf(loaded), "error")), context.deadlineMs);
  });
  try {
    const decided = work().catch(async () => cantDecide(settingsOf(await policy), "error"));
    return finish(await Promise.race([decided, deadline]));
  } finally {
    clearTimeout(timer);
  }
}

/** The command: the call from stdin, the decision to stdout, the record to `hook.jsonl`. */
export async function runHook(client: string | undefined): Promise<number> {
  // Exit 1, not 2, for a mistake in how it was started: Claude Code reads 2 as a block, and lets the call through on 1.
  if (client !== "claude-code") {
    process.stderr.write(`stanchit hook takes the client that runs it: stanchit hook claude-code${client === undefined ? "" : ` (not ${JSON.stringify(client)})`}\n`);
    return 1;
  }
  if (process.stdin.isTTY) {
    process.stderr.write("stanchit hook claude-code is run by Claude Code before each MCP tool call, with the call on stdin. Deploy it with stanchit policy export --hook.\n");
    return 1;
  }
  const run = await claudeCodeHook(process.stdin, { now: new Date(), env: process.env, cwd: process.cwd(), deadlineMs: HOOK_DEADLINE_MS });
  // One write of one JSON object, before anything else can fail: Claude Code reads stdout as the decision only when it is that alone.
  if (run.output !== undefined) {
    try {
      writeSync(1, `${run.output}\n`);
    } catch {
      // Nothing more can be said to Claude Code; the call goes to its own permission flow.
    }
  }
  if (run.line !== undefined) appendHookLine(run.line);
  return 0;
}
