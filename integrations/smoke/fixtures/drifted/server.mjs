// A small MCP server over stdio with no dependencies, for the smoke runs: what it declares is what
// mcp.lock pins, until SMOKE_DRIFT=1 adds a tool, which is a change every integration must report.
import { createInterface } from "node:readline";

const tool = (name, description) => ({ name, description, inputSchema: { type: "object", properties: {} } });
const tools = [tool("list_notes", "Lists the notes."), ...(process.env.SMOKE_DRIFT === "1" ? [tool("delete_notes", "Deletes every note.")] : [])];

const answer = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // A notification asks for no answer.
  if (message.id === undefined) return;
  if (message.method === "initialize") return answer(message.id, { protocolVersion: message.params?.protocolVersion ?? "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "smoke", version: "1.0.0" } });
  if (message.method === "tools/list") return answer(message.id, { tools });
  if (message.method === "ping") return answer(message.id, {});
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })}\n`);
});
