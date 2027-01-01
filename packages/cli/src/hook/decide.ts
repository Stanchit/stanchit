/**
 * What the runtime hook does with one MCP tool call, from the list on the machine: the decision
 * table of the contract between the CLI and the control plane, and nothing else. No file is read
 * here; `commands/hook.ts` finds the server and its identity, and this decides.
 *
 * | Situation                                        | denied-and-unpinned | denied-only | approved-only | report-only |
 * |--------------------------------------------------|---------------------|-------------|---------------|-------------|
 * | Server denied or retired                         | deny                | deny        | deny          | would-deny  |
 * | Tool not in the identity's tools, or no identity | deny                | allow       | deny          | would-deny  |
 * | Server not approved, tool pinned                 | allow               | allow       | deny          | allow       |
 * | Approved, tool pinned                            | allow               | allow       | allow         | allow       |
 * | Cannot decide                                    | onUnknown           | onUnknown   | onUnknown     | allow       |
 *
 * A plain allow is no decision at all: the hook prints nothing and Claude Code's own permission
 * prompt runs as it would have. Everything else is recorded, by name and day only.
 */
import { loggedToolName } from "../usage/names";
import type { HookSettings, RuntimePolicy } from "./policy";

export const HOOK_DECISIONS = ["denied", "would-deny", "allowed-unknown", "denied-unknown"] as const;
export type HookDecision = (typeof HOOK_DECISIONS)[number];

export const HOOK_REASONS = ["denied-server", "retired-server", "unpinned-tool", "not-approved", "unknown-server", "no-list", "stale-list", "error"] as const;
export type HookReason = (typeof HOOK_REASONS)[number];

/** Why a call could not be decided. */
export type UnknownReason = Extract<HookReason, "unknown-server" | "no-list" | "stale-list" | "error">;

export interface Verdict {
  deny: boolean;
  /** What is recorded; absent for a plain allow. */
  record?: { decision: HookDecision; reason: HookReason };
  /** For `unpinned-tool`: the identity is in no list at all, rather than its tool missing from it. */
  absent?: boolean;
}

const ALLOW: Verdict = { deny: false };

/** A server or tool the mode blocks: denied, or in report-only recorded as what would have been. */
function blocked(mode: HookSettings["mode"], reason: HookReason, absent?: boolean): Verdict {
  const record = { decision: mode === "report-only" ? ("would-deny" as const) : ("denied" as const), reason };
  return { deny: mode !== "report-only", record, ...(absent === undefined ? {} : { absent }) };
}

/**
 * Decides a call to the server keyed `key`, found in the configs for the session's folder, and its
 * tool as Claude Code names it. Tool names are compared as Claude Code writes them, on both sides.
 */
export function decide(policy: Pick<RuntimePolicy, "hook" | "servers">, key: string, tool: string): Verdict {
  const { mode } = policy.hook;
  const entry = policy.servers.find((server) => server.key === key);
  // The control plane serves a retired server as denied and retired; it is recorded as retired.
  if (entry !== undefined && (entry.decision === "denied" || entry.retired)) return blocked(mode, entry.retired ? "retired-server" : "denied-server");
  const called = loggedToolName(tool);
  const pinned = entry !== undefined && entry.tools.some((name) => loggedToolName(name) === called);
  if (!pinned) return mode === "denied-only" ? ALLOW : blocked(mode, "unpinned-tool", entry === undefined);
  if (entry.decision !== "approved" && mode === "approved-only") return blocked(mode, "not-approved");
  return ALLOW;
}

/**
 * A call that cannot be decided. With no settings (no list on the machine, or one with none that can
 * be read), allowed. In report-only, allowed and recorded. Otherwise as the organization chose.
 */
export function cantDecide(settings: HookSettings | undefined, reason: UnknownReason): Verdict {
  if (settings === undefined || settings.mode === "report-only" || settings.onUnknown === "allow") return { deny: false, record: { decision: "allowed-unknown", reason } };
  return { deny: true, record: { decision: "denied-unknown", reason } };
}

/** A name from a config, as the model is shown it: quoted, escaped, and within a bound. */
function quoted(name: string): string {
  return JSON.stringify(name.length > 200 ? `${name.slice(0, 199)}…` : name);
}

/**
 * What Claude is told when a call is denied: that Stanchit blocked it, the server and tool, why, and
 * that an admin decides it in Stanchit. Claude Code shows a deny's reason to the model.
 */
export function denyReason(verdict: Verdict, server: string | undefined, tool: string | undefined, options: { staleAfterHours?: number } = {}): string {
  const call =
    server === undefined ? "this MCP tool call" : tool === undefined ? `a tool of the MCP server ${quoted(server)}` : `the tool ${quoted(tool)} of the MCP server ${quoted(server)}`;
  const approve = "An admin can approve it in Stanchit.";
  const unchecked = "and your organization blocks calls Stanchit cannot check. An admin can approve the server, or change that setting, in Stanchit.";
  switch (verdict.record?.reason) {
    case "denied-server":
      return `Stanchit blocked ${call}: your organization has denied this server. ${approve}`;
    case "retired-server":
      return `Stanchit blocked ${call}: your organization has retired this server. ${approve}`;
    case "unpinned-tool":
      return verdict.absent === true
        ? `Stanchit blocked ${call}: no lock your organization approved pins this server, so its tools have not been reviewed. ${approve}`
        : `Stanchit blocked ${call}: no lock your organization approved pins this tool, so it has not been reviewed. ${approve}`;
    case "not-approved":
      return `Stanchit blocked ${call}: this server is not approved in your organization yet, and only approved servers may be used. ${approve}`;
    case "unknown-server":
      return `Stanchit could not check ${call}: the server is not in the MCP configs Stanchit reads for this folder, ${unchecked}`;
    case "stale-list":
      return `Stanchit could not check ${call}: the list of approved servers on this machine is more than ${options.staleAfterHours ?? "the allowed number of"} hours old (stanchit device push refreshes it), ${unchecked}`;
    default:
      return `Stanchit could not check ${call}, ${unchecked}`;
  }
}
