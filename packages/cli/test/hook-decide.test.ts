/**
 * The runtime hook's decision table, row by row and mode by mode, as the contract between the CLI
 * and the control plane writes it, and the list it decides from as this version reads it.
 */
import { describe, expect, it } from "vitest";
import { cantDecide, decide, denyReason, type Verdict } from "../src/hook/decide";
import { HOOK_MODES, isStale, readRuntimePolicy, type HookMode, type RuntimePolicy } from "../src/hook/policy";

const KEY = "stdio:npx:@modelcontextprotocol/server-memory";

function policy(mode: HookMode, server?: Partial<RuntimePolicy["servers"][number]>, onUnknown: "allow" | "deny" = "allow"): RuntimePolicy {
  return {
    version: 1,
    generatedAt: "2026-12-31T10:00:00.000Z",
    staleAfterHours: 168,
    hook: { mode, onUnknown },
    servers: server === undefined ? [] : [{ key: KEY, label: "@modelcontextprotocol/server-memory", decision: "approved", retired: false, tools: ["read_graph", "files.read"], ...server }],
  };
}

const ALLOW: Verdict = { deny: false };
const deny = (reason: string, absent?: boolean): Verdict => ({ deny: true, record: { decision: "denied", reason } as Verdict["record"], ...(absent === undefined ? {} : { absent }) });
const wouldDeny = (reason: string, absent?: boolean): Verdict => ({ deny: false, record: { decision: "would-deny", reason } as Verdict["record"], ...(absent === undefined ? {} : { absent }) });

/*
 * Each row of the table, with the server's entry in the list and the tool called, and what each mode
 * does: in the contract's order, denied-and-unpinned, denied-only, approved-only, report-only.
 */
const ROWS: Array<{ row: string; server: Partial<RuntimePolicy["servers"][number]> | undefined; tool: string; expected: Record<HookMode, Verdict> }> = [
  {
    row: "server denied",
    server: { decision: "denied" },
    tool: "read_graph",
    expected: { "denied-and-unpinned": deny("denied-server"), "denied-only": deny("denied-server"), "approved-only": deny("denied-server"), "report-only": wouldDeny("denied-server") },
  },
  {
    row: "server retired, still marked approved",
    server: { retired: true },
    tool: "read_graph",
    expected: { "denied-and-unpinned": deny("retired-server"), "denied-only": deny("retired-server"), "approved-only": deny("retired-server"), "report-only": wouldDeny("retired-server") },
  },
  {
    row: "server retired, as the control plane serves one: denied and retired",
    server: { decision: "denied", retired: true },
    tool: "read_graph",
    expected: { "denied-and-unpinned": deny("retired-server"), "denied-only": deny("retired-server"), "approved-only": deny("retired-server"), "report-only": wouldDeny("retired-server") },
  },
  {
    row: "tool not in the identity's tools",
    server: {},
    tool: "write_graph",
    expected: { "denied-and-unpinned": deny("unpinned-tool", false), "denied-only": ALLOW, "approved-only": deny("unpinned-tool", false), "report-only": wouldDeny("unpinned-tool", false) },
  },
  {
    row: "identity absent from the list",
    server: undefined,
    tool: "read_graph",
    expected: { "denied-and-unpinned": deny("unpinned-tool", true), "denied-only": ALLOW, "approved-only": deny("unpinned-tool", true), "report-only": wouldDeny("unpinned-tool", true) },
  },
  {
    row: "found only (no reading yet), so no tools",
    server: { decision: "pending", tools: [] },
    tool: "read_graph",
    expected: { "denied-and-unpinned": deny("unpinned-tool", false), "denied-only": ALLOW, "approved-only": deny("unpinned-tool", false), "report-only": wouldDeny("unpinned-tool", false) },
  },
  {
    row: "server pending, tool pinned",
    server: { decision: "pending" },
    tool: "read_graph",
    expected: { "denied-and-unpinned": ALLOW, "denied-only": ALLOW, "approved-only": deny("not-approved"), "report-only": ALLOW },
  },
  {
    row: "a decision this version does not know, tool pinned",
    server: { decision: "escalated" },
    tool: "read_graph",
    expected: { "denied-and-unpinned": ALLOW, "denied-only": ALLOW, "approved-only": deny("not-approved"), "report-only": ALLOW },
  },
  {
    row: "approved and tool pinned",
    server: {},
    tool: "read_graph",
    expected: { "denied-and-unpinned": ALLOW, "denied-only": ALLOW, "approved-only": ALLOW, "report-only": ALLOW },
  },
  {
    row: "approved, tool pinned under a name Claude Code writes differently",
    server: {},
    tool: "files_read",
    expected: { "denied-and-unpinned": ALLOW, "denied-only": ALLOW, "approved-only": ALLOW, "report-only": ALLOW },
  },
];

describe("the decision table", () => {
  for (const { row, server, tool, expected } of ROWS) {
    for (const mode of HOOK_MODES) {
      it(`${row}: ${mode}`, () => {
        expect(decide(policy(mode, server), KEY, tool)).toEqual(expected[mode]);
      });
    }
  }

  it("does not let onUnknown change a call it can decide", () => {
    for (const mode of HOOK_MODES) expect(decide(policy(mode, {}, "deny"), KEY, "read_graph")).toEqual(ALLOW);
  });
});

describe("a call it cannot decide", () => {
  const reasons = ["unknown-server", "no-list", "stale-list", "error"] as const;
  for (const mode of HOOK_MODES) {
    for (const onUnknown of ["allow", "deny"] as const) {
      it(`${mode}, onUnknown ${onUnknown}`, () => {
        for (const reason of reasons) {
          const denied = mode !== "report-only" && onUnknown === "deny";
          expect(cantDecide({ mode, onUnknown }, reason)).toEqual({ deny: denied, record: { decision: denied ? "denied-unknown" : "allowed-unknown", reason } });
        }
      });
    }
  }

  it("is allowed, and recorded, with no settings to go by", () => {
    expect(cantDecide(undefined, "no-list")).toEqual({ deny: false, record: { decision: "allowed-unknown", reason: "no-list" } });
    expect(cantDecide(undefined, "error")).toEqual({ deny: false, record: { decision: "allowed-unknown", reason: "error" } });
  });
});

describe("what Claude is told", () => {
  it("names Stanchit, the server and the tool, why, and that an admin approves it in Stanchit", () => {
    const text = denyReason(deny("unpinned-tool", false), "memory", "write_graph");
    expect(text).toBe('Stanchit blocked the tool "write_graph" of the MCP server "memory": no lock your organization approved pins this tool, so it has not been reviewed. An admin can approve it in Stanchit.');
    expect(denyReason(deny("denied-server"), "memory", "read_graph")).toMatch(/^Stanchit blocked .*"memory".*denied this server\. An admin can approve it in Stanchit\.$/);
    expect(denyReason(deny("retired-server"), "memory", "read_graph")).toContain("retired this server");
    expect(denyReason(deny("not-approved"), "memory", "read_graph")).toContain("not approved in your organization yet");
    expect(denyReason(deny("unpinned-tool", true), "memory", "read_graph")).toContain("pins this server");
  });

  it("says why a call it could not check was blocked", () => {
    expect(denyReason(cantDecide({ mode: "denied-and-unpinned", onUnknown: "deny" }, "unknown-server"), "memory", "x")).toMatch(/^Stanchit could not check .*not in the MCP configs Stanchit reads for this folder.*in Stanchit\.$/);
    expect(denyReason(cantDecide({ mode: "denied-and-unpinned", onUnknown: "deny" }, "stale-list"), "memory", "x", { staleAfterHours: 168 })).toContain("more than 168 hours old");
    expect(denyReason(cantDecide({ mode: "denied-and-unpinned", onUnknown: "deny" }, "error"), undefined, undefined)).toMatch(/^Stanchit could not check this MCP tool call, /);
  });

  it("quotes and escapes a name from a config, and cuts a long one", () => {
    const text = denyReason(deny("denied-server"), 'evil"\nname', "t".repeat(500));
    expect(text).toContain('"evil\\"\\nname"');
    expect(text).not.toContain("\n");
    expect(text).toContain(`"${"t".repeat(199)}…"`);
  });
});

describe("the list as this version reads it", () => {
  const body = { ...policy("denied-and-unpinned", {}), extra: "ignored" };

  it("reads the contract's shape, and drops what it does not know", () => {
    expect(readRuntimePolicy(body)).toEqual(policy("denied-and-unpinned", {}));
    // `retired` left out reads as not retired, and a label left out as the key.
    const { retired: _retired, label: _label, ...bare } = policy("denied-only", {}).servers[0]!;
    expect(readRuntimePolicy({ ...body, servers: [bare] })).toEqual({ ...policy("denied-and-unpinned", {}), servers: [{ ...bare, label: KEY, retired: false }] });
  });

  it.each([
    ["another version", { ...body, version: 2 }, /version is 2/],
    ["no time it was made", { ...body, generatedAt: "yesterday" }, /generatedAt/],
    ["no limit on its age", { ...body, staleAfterHours: 0 }, /staleAfterHours/],
    ["a mode it does not know", { ...body, hook: { mode: "strict", onUnknown: "allow" } }, /mode/],
    ["no answer for a call it cannot decide", { ...body, hook: { mode: "denied-only" } }, /cannot decide/],
    ["servers that are not a list", { ...body, servers: {} }, /not a list/],
    ["a server with no key", { ...body, servers: [{ decision: "approved", tools: [] }] }, /no key/],
    ["tools that are not names", { ...body, servers: [{ key: KEY, decision: "approved", tools: [1] }] }, /tools/],
  ])("refuses a list with %s", (_what, value, problem) => {
    const read = readRuntimePolicy(value);
    expect(read).toEqual({ problem: expect.stringMatching(problem) });
  });

  it("is stale once older than its limit, by when the control plane made it", () => {
    const list = policy("denied-and-unpinned");
    expect(isStale(list, new Date("2027-01-07T09:59:59.000Z"))).toBe(false);
    expect(isStale(list, new Date("2027-01-07T10:00:01.000Z"))).toBe(true);
  });
});
