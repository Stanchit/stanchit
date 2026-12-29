/**
 * Codex's session logs, as `device push` counts MCP tool calls from them.
 *
 * Read in Codex's source at 0.180.0 (`codex-rs/rollout`, `codex-rs/history`, `codex-rs/protocol`),
 * since the logs this was first checked against (0.148) held no MCP call. A session is one JSONL file,
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`, or `$CODEX_HOME/archived_sessions/rollout-*.jsonl`
 * once it is archived; `CODEX_HOME` is `~/.codex` unless set. Each line is
 * `{"timestamp":…,"type":…,"payload":…}`. The first is the `session_meta`, whose `cwd` is the folder
 * the session started in. A finished MCP call is an `event_msg`, in one of two shapes by the
 * session's history mode:
 *
 *   {"type":"mcp_tool_call_end","call_id":…,"invocation":{"server":…,"tool":…}}
 *   {"type":"item_completed","item":{"type":"McpToolCall","id":…,"server":…,"tool":…}}
 *
 * Both name the server as the config does and the tool as the server declares it, so nothing is
 * worked out from a joined name. The model's own `function_call` record of the same call is not
 * counted: it is the same call, under a name Codex may have shortened. Codex compresses a log
 * (`.jsonl.zst`) a week after its last change, which is past every day counted here, so only the
 * plain files are read.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ToolCall } from ".";

const LEGACY = Buffer.from("mcp_tool_call_end");
const PAGINATED = Buffer.from('"McpToolCall"');
const META = Buffer.from('"session_meta"');

/** Where Codex keeps its config and sessions. A relative `CODEX_HOME` is relative to wherever Codex was started, which this cannot know. */
export function codexHome(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const configured = env["CODEX_HOME"];
  return configured && isAbsolute(configured) ? configured : join(home, ".codex");
}

export function codexLogFolders(env: Record<string, string | undefined> = process.env, home: string = homedir()): string[] {
  return ["sessions", "archived_sessions"].map((folder) => join(codexHome(env, home), folder));
}

export function mayHoldCodexCall(line: Buffer): boolean {
  return line.includes(LEGACY) || line.includes(PAGINATED);
}

export function mayHoldCodexFolder(line: Buffer): boolean {
  return line.includes(META);
}

/** The folder the session started in, when this record is the one that says. */
export function codexFolder(record: Record<string, unknown>): string | undefined {
  if (record["type"] !== "session_meta") return undefined;
  const cwd = fields(record["payload"])?.["cwd"];
  return typeof cwd === "string" ? cwd : undefined;
}

/** The MCP call a record says has finished: its id, server and tool, and nothing else of it. */
export function codexCalls(record: Record<string, unknown>): ToolCall[] {
  if (record["type"] !== "event_msg") return [];
  const event = fields(record["payload"]);
  let call: Record<string, unknown> | undefined;
  let id: unknown;
  if (event?.["type"] === "mcp_tool_call_end") {
    call = fields(event["invocation"]);
    id = event["call_id"];
  } else if (event?.["type"] === "item_completed") {
    call = fields(event["item"]);
    if (call?.["type"] !== "McpToolCall") return [];
    id = call["id"];
  }
  if (typeof call?.["server"] !== "string" || typeof call["tool"] !== "string") return [];
  return [{ id: typeof id === "string" ? id : undefined, server: call["server"], tool: call["tool"] }];
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
