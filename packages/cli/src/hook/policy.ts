/**
 * The list the runtime hook decides from: what `GET /api/v1/devices/policy` answers, kept on the
 * machine by `stanchit device push` in `policy.json`, with when it was fetched and from where.
 *
 * Read on every MCP tool call, so it is checked by hand here rather than through a schema library,
 * and kept small: what the hook needs and nothing else. A list this version cannot read is not a
 * list, and the hook treats the call as one it cannot decide.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stanchitHome } from "../lib/config-home";

/** What the hook blocks, as an admin chooses it in the control plane's Policy page. */
export const HOOK_MODES = ["denied-and-unpinned", "denied-only", "approved-only", "report-only"] as const;
export type HookMode = (typeof HOOK_MODES)[number];

/** What the hook does with a call it cannot decide: no list, a stale one, a server not in the configs, an error. */
export const ON_UNKNOWN = ["allow", "deny"] as const;
export type OnUnknown = (typeof ON_UNKNOWN)[number];

export interface HookSettings {
  mode: HookMode;
  onUnknown: OnUnknown;
}

/** A server identity the organization holds a decision or a pin for. */
export interface PolicyServer {
  key: string;
  label: string;
  /** `approved`, `denied` or `pending`; anything else this version does not know is read as not approved. */
  decision: string;
  retired: boolean;
  /** The raw names of every tool a baseline of this identity declares, in any project. */
  tools: string[];
}

/** The control plane's answer, as the contract has it. */
export interface RuntimePolicy {
  version: 1;
  generatedAt: string;
  /** A list older than this, by `generatedAt`, is one the hook cannot decide from. */
  staleAfterHours: number;
  hook: HookSettings;
  servers: PolicyServer[];
}

/** As `device push` keeps it. */
export interface KeptPolicy extends RuntimePolicy {
  fetchedAt: string;
  /** The control plane it came from, as `device push` was pointed at it. */
  api: string;
}

/** Where `device push` keeps the list. */
export function policyPath(): string {
  return join(stanchitHome(), "policy.json");
}

/** Bounds on what is taken as a list, past which it is a problem rather than a slow read on every call. */
export const MAX_POLICY_BYTES = 16 * 1024 * 1024;
const MAX_SERVERS = 100_000;
const MAX_KEY = 4_096;
const MAX_TOOLS = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The hook's settings, when the value holds readable ones, whatever else is wrong with it. */
export function hookSettingsOf(value: unknown): HookSettings | undefined {
  const hook = isRecord(value) ? value["hook"] : undefined;
  if (!isRecord(hook)) return undefined;
  const { mode, onUnknown } = hook;
  if (!(HOOK_MODES as readonly unknown[]).includes(mode) || !(ON_UNKNOWN as readonly unknown[]).includes(onUnknown)) return undefined;
  return { mode: mode as HookMode, onUnknown: onUnknown as OnUnknown };
}

/** The list, or why it is not one this version can decide from. Keys it does not know are dropped. */
export function readRuntimePolicy(value: unknown): RuntimePolicy | { problem: string } {
  if (!isRecord(value)) return { problem: "it is not a JSON object" };
  if (value["version"] !== 1) return { problem: `its version is ${JSON.stringify(value["version"]) ?? "missing"}, and this version of stanchit reads version 1` };
  const { generatedAt, staleAfterHours, servers } = value;
  if (typeof generatedAt !== "string" || !Number.isFinite(Date.parse(generatedAt))) return { problem: "`generatedAt` is not a time" };
  if (typeof staleAfterHours !== "number" || !Number.isFinite(staleAfterHours) || staleAfterHours <= 0) return { problem: "`staleAfterHours` is not a positive number" };
  const hook = hookSettingsOf(value);
  if (hook === undefined) return { problem: `\`hook\` does not name a mode (${HOOK_MODES.join(", ")}) and what to do with a call it cannot decide (allow or deny)` };
  if (!Array.isArray(servers)) return { problem: "`servers` is not a list" };
  if (servers.length > MAX_SERVERS) return { problem: `it lists ${servers.length} servers, more than the ${MAX_SERVERS.toLocaleString("en-US")} this version reads` };
  const read: PolicyServer[] = [];
  for (const [index, entry] of servers.entries()) {
    if (!isRecord(entry)) return { problem: `server ${index} is not an object` };
    const { key, label, decision, retired, tools } = entry;
    if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY) return { problem: `server ${index} has no key` };
    if (typeof decision !== "string") return { problem: `server ${index} has no decision` };
    if (retired !== undefined && typeof retired !== "boolean") return { problem: `server ${index}'s \`retired\` is not true or false` };
    if (!Array.isArray(tools) || tools.length > MAX_TOOLS || tools.some((tool) => typeof tool !== "string")) return { problem: `server ${index}'s \`tools\` is not a list of names` };
    read.push({ key, label: typeof label === "string" ? label : key, decision, retired: retired === true, tools: tools as string[] });
  }
  return { version: 1, generatedAt, staleAfterHours, hook, servers: read };
}

/** Whether a list is too old to decide from, by when the control plane made it. */
export function isStale(policy: Pick<RuntimePolicy, "generatedAt" | "staleAfterHours">, now: Date): boolean {
  return now.getTime() - Date.parse(policy.generatedAt) > policy.staleAfterHours * 3_600_000;
}

/** The list as `device push` kept it, or why it cannot be read; undefined when there is none. */
export async function readKeptPolicy(path: string = policyPath()): Promise<KeptPolicy | { problem: string } | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? undefined : { problem: `it could not be read (${code ?? (error as Error).message})` };
  }
  if (text.length > MAX_POLICY_BYTES) return { problem: `it is larger than ${MAX_POLICY_BYTES / 1024 / 1024} MiB` };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "it is not valid JSON" };
  }
  const policy = readRuntimePolicy(value);
  if ("problem" in policy) return policy;
  const { fetchedAt, api } = value as Record<string, unknown>;
  return { ...policy, fetchedAt: typeof fetchedAt === "string" ? fetchedAt : "", api: typeof api === "string" ? api : "" };
}
