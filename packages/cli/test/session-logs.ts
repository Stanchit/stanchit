/**
 * Records of session logs, synthetic and shaped as Claude Code 2.1.325 and Codex 0.180.0 write them:
 * what `device push` reads its tool-call counts from.
 */

export interface Use {
  id: string;
  name: string;
  input?: unknown;
}

let serial = 0;
/** An assistant record making these tool calls, as Claude Code writes one. */
export function assistant(timestamp: string, cwd: string | undefined, uses: Use[], thinking = "Looking at it."): string {
  serial += 1;
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: "external",
    ...(cwd === undefined ? {} : { cwd }),
    sessionId: "00000000-0000-4000-8000-000000000001",
    version: "2.1.325",
    gitBranch: "main",
    message: {
      id: `msg_${serial}`,
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "thinking", thinking }, ...uses.map((use) => ({ type: "tool_use", id: use.id, name: use.name, input: use.input ?? {}, caller: { type: "direct" } }))],
      stop_reason: "tool_use",
    },
    requestId: `req_${serial}`,
    type: "assistant",
    uuid: `00000000-0000-4000-8000-${String(serial).padStart(12, "0")}`,
    timestamp,
  });
}

/** What the person typed. */
export function prompt(timestamp: string, cwd: string | undefined, text: string): string {
  return JSON.stringify({ parentUuid: null, isSidechain: false, ...(cwd === undefined ? {} : { cwd }), type: "user", message: { role: "user", content: text }, timestamp });
}

/** What a tool answered. */
export function result(timestamp: string, cwd: string | undefined, id: string, text: string): string {
  return JSON.stringify({
    ...(cwd === undefined ? {} : { cwd }),
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] },
    toolUseResult: [{ type: "text", text }],
    timestamp,
  });
}

/** The conversation as sent to the model again: it repeats calls, and is not one. */
export function replay(uses: Use[]): string {
  return JSON.stringify({ type: "api-request-blob", hash: "h", sessionId: "s", message: { role: "assistant", content: uses.map((use) => ({ type: "tool_use", id: use.id, name: use.name, input: {} })) } });
}

/** The first line of a Codex session: where it was started, among the rest of what it says. */
export function codexMeta(timestamp: string, cwd: string): string {
  const id = "0199a213-81c0-7800-8aa1-bbab2a035a53";
  return JSON.stringify({ timestamp, type: "session_meta", payload: { session_id: id, id, timestamp, cwd, originator: "codex_cli_rs", cli_version: "0.180.0", source: "cli" } });
}

/** A finished MCP call as Codex writes it in a `legacy` session. */
export function codexLegacy(timestamp: string, callId: string, server: string, tool: string): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: { type: "mcp_tool_call_end", call_id: callId, turn_id: "turn_1", invocation: { server, tool, arguments: { q: "text" } }, duration: { secs: 0, nanos: 1 }, result: { Ok: { content: [{ type: "text", text: "answer" }] } } },
  });
}

/** The same in a `paginated` one. */
export function codexItem(timestamp: string, id: string, server: string, tool: string): string {
  return JSON.stringify({
    timestamp,
    ordinal: 7,
    type: "event_msg",
    payload: { type: "item_completed", thread_id: "t", turn_id: "turn_1", item: { type: "McpToolCall", id, server, tool, arguments: { q: "text" }, status: "completed" } },
  });
}
