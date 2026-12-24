/**
 * The change record: for each public server the crawl has read, the runs in which it changed what
 * it declares, how severe each change was, and where its publisher says it lives.
 *
 * `records.json`, beside the corpus on the state branch and as public as it. The control plane reads
 * it once a day and shows a server's record beside Approve. Facts only: every number is a crawl
 * run's, an event is a run's own diff of two captures, and nothing here is a score.
 *
 * history.json already knew how often each server drifted, as a count. The count cannot say what
 * changed, and a run's `changes` were reported and then thrown away. Each run now appends its own
 * events here; the runs before are rebuilt once from the state branch's history, which kept every
 * run's corpus (backfill.ts).
 *
 * Every string in it came from somebody else: registry names, URLs and package names from the
 * public registry, member names from the servers themselves. Each is bounded and stripped of
 * control and formatting characters here, and the control plane validates and bounds them again.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeUrl } from "@stanchit/core";
import type { Change, ChangeKind } from "../diff/types";
import { own, setOwn } from "../lib/own";
import type { LockedSubject } from "../lock/types";
import type { FailureStreak, History } from "./state";

export const RECORDS_FILE = "records.json";
export const RECORDS_VERSION = 1;
/** Where the file and the corpus behind every figure in it can be read. */
export const RECORDS_SOURCE = "https://github.com/Stanchit/stanchit/tree/crawl-state";

/** Member names kept on one event. The counts cover every change; the names are a pointer. */
export const MAX_EVENT_MEMBERS = 20;
/** A registry name longer than this is not given a record. The registry's own longest is under 200. */
export const MAX_NAME_LENGTH = 256;
/** A tool, resource or prompt name, in code points. MCP's own limit for a tool name is 128. */
export const MAX_MEMBER_LENGTH = 128;
export const MAX_URL_LENGTH = 2048;
export const MAX_PACKAGE_NAME_LENGTH = 256;
export const MAX_VERSION_LENGTH = 128;
/** Remotes or packages kept from one registry entry. */
export const MAX_LISTED = 16;

export interface RecordEvent {
  /** The run's `at`. */
  at: string;
  high: number;
  medium: number;
  low: number;
  /** Change kind → how many of that kind, keys sorted. */
  kinds: Partial<Record<ChangeKind, number>>;
  /** The tools, resources and prompts the changes are scoped to: sorted, at most MAX_EVENT_MEMBERS. */
  members: string[];
}

export interface RecordPackage {
  ecosystem: "npm" | "pypi" | "oci";
  name: string;
  version: string;
}

export interface RecordFailing {
  kind: FailureStreak["kind"];
  since: string;
  consecutive: number;
}

export interface ServerRecord {
  /** The registry name before its first `/`. */
  namespace: string;
  remotes: string[];
  packages: RecordPackage[];
  repository: string | null;
  websiteUrl: string | null;
  firstSeenAt: string;
  lastCheckedAt: string;
  comparisons: number;
  driftEvents: number;
  failing: RecordFailing | null;
  /** Oldest first. */
  events: RecordEvent[];
}

export interface RecordRun {
  at: string;
  /** The state-branch commit holding this run's state, or null when none is known. */
  commit: string | null;
}

export interface Records {
  version: typeof RECORDS_VERSION;
  generatedAt: string;
  source: string;
  runs: RecordRun[];
  servers: Record<string, ServerRecord>;
}

/** What a registry entry says about where its server lives, as far as it can be trusted. See registry.ts. */
export interface ServerMeta {
  remotes: string[];
  packages: RecordPackage[];
  repository: string | null;
  websiteUrl: string | null;
}

// Controls, formatting characters (bidi overrides, zero-width), lone surrogates, and the two Unicode line breaks.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;
const UNSAFE_OR_SPACE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\s]/u;

/** Text somebody else wrote, with nothing in it that can move a cursor or reorder a line, cut to `max` code points. */
export function cleanText(value: string, max: number): string {
  const stripped = value.length > max * 4 ? value.slice(0, max * 4) : value;
  return Array.from(stripped.replace(UNSAFE, "")).slice(0, max).join("");
}

/** A registry name fit to key a record: bounded, and nothing in it that is not printable. */
export function recordableName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_NAME_LENGTH && !UNSAFE_OR_SPACE.test(name);
}

/** An http(s) address as the lock writes one (no query, no userinfo, no key-shaped path segment), or null. Refused rather than repaired. */
export function cleanUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || UNSAFE_OR_SPACE.test(value)) return null;
  if (!/^https?:\/\/[^/]/i.test(value)) return null;
  const sanitized = sanitizeUrl(value);
  return sanitized.length <= MAX_URL_LENGTH && !UNSAFE_OR_SPACE.test(sanitized) ? sanitized : null;
}

/** A package name or version as the registry gives it, or null if it is not one. */
function cleanToken(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max && !UNSAFE_OR_SPACE.test(value) ? value : null;
}

const ECOSYSTEMS: ReadonlySet<string> = new Set(["npm", "pypi", "oci"]);

/** A registry package entry, if it names an npm, PyPI or OCI package by a name and an exact version. */
export function cleanPackage(registryType: unknown, identifier: unknown, version: unknown): RecordPackage | null {
  if (typeof registryType !== "string" || !ECOSYSTEMS.has(registryType)) return null;
  const name = cleanToken(identifier, MAX_PACKAGE_NAME_LENGTH);
  const exact = cleanToken(version, MAX_VERSION_LENGTH);
  return name === null || exact === null ? null : { ecosystem: registryType as RecordPackage["ecosystem"], name, version: exact };
}

/** At most MAX_LISTED, the first of each. */
export function firstDistinct<T>(items: Iterable<T | null>, key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    if (item === null || seen.has(key(item))) continue;
    seen.add(key(item));
    kept.push(item);
    if (kept.length >= MAX_LISTED) break;
  }
  return kept;
}

export function namespaceOf(name: string): string {
  const slash = name.indexOf("/");
  return slash < 0 ? name : name.slice(0, slash);
}

/** The address a corpus lock reached the server at, for a server the registry no longer describes. */
export function lockedRemotes(subject: LockedSubject | undefined): string[] {
  if (subject?.kind !== "mcp-server" || (subject.transport.type !== "http" && subject.transport.type !== "sse")) return [];
  const url = cleanUrl(subject.transport.url);
  return url === null ? [] : [url];
}

function byKey<T>(record: Record<string, T>): Record<string, T> {
  const sorted = Object.create(null) as Record<string, T>;
  for (const key of Object.keys(record).sort()) setOwn(sorted, key, record[key] as T);
  return sorted;
}

/** One run's changes to one server, as the event the record keeps. */
export function eventFrom(at: string, changes: readonly Change[]): RecordEvent {
  const counts = { high: 0, medium: 0, low: 0 };
  const kinds: Partial<Record<ChangeKind, number>> = {};
  const members = new Set<string>();
  for (const change of changes) {
    counts[change.severity] += 1;
    kinds[change.kind] = (kinds[change.kind] ?? 0) + 1;
    if (typeof change.member !== "string") continue;
    const member = cleanText(change.member, MAX_MEMBER_LENGTH);
    if (member.length > 0) members.add(member);
  }
  return { at, ...counts, kinds: byKey(kinds), members: [...members].sort().slice(0, MAX_EVENT_MEMBERS) };
}

/** Changes by the server they belong to. */
export function changesByServer(changes: readonly Change[]): Map<string, Change[]> {
  const grouped = new Map<string, Change[]>();
  for (const change of changes) {
    const list = grouped.get(change.server);
    if (list) list.push(change);
    else grouped.set(change.server, [change]);
  }
  return grouped;
}

export function failingOf(streak: FailureStreak | undefined): RecordFailing | null {
  return streak === undefined ? null : { kind: streak.kind, since: streak.firstFailedAt, consecutive: streak.consecutive };
}

/** Adds an event, or replaces the one already recorded for the same run, keeping them oldest first. */
export function addEvent(events: RecordEvent[], event: RecordEvent): RecordEvent[] {
  return [...events.filter((existing) => existing.at !== event.at), event].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function emptyRecords(now: Date): Records {
  return { version: RECORDS_VERSION, generatedAt: now.toISOString(), source: RECORDS_SOURCE, runs: [], servers: {} };
}

export interface RecordRunInput {
  history: History;
  /** This run's changes, as diffed. Only like-for-like comparisons reach here: see run.ts. */
  changes: readonly Change[];
  /** The run they belong to. */
  at: string;
  /** What the registry said this run about each server it listed. */
  meta: ReadonlyMap<string, ServerMeta>;
  /** The corpus lock of each server, for the address of one the registry no longer lists. */
  locked: (name: string) => LockedSubject | undefined;
  /** The run whose state this run started from, and the commit that held it, when known. */
  started?: { at: string; commit: string };
  now: Date;
}

/**
 * The record after one run: every server history.json has an observation for, its counts as the
 * run left them, and an event for each that changed.
 *
 * A server pruned from the corpus keeps its record: what was measured while it was listed is still
 * the record. A server never captured has none, because there is nothing it could have changed
 * from: history.json has no observation of it, only its failures.
 */
export function recordRun(previous: Records | undefined, input: RecordRunInput): Records {
  const { history } = input;
  const known = new Map((previous?.runs ?? []).map((run) => [run.at, run.commit]));
  if (input.started !== undefined) known.set(input.started.at, input.started.commit);
  const runs = history.runs.map((run): RecordRun => ({ at: run.at, commit: known.get(run.at) ?? null }));

  const servers: Record<string, ServerRecord> = Object.create(null) as Record<string, ServerRecord>;
  for (const [name, record] of Object.entries(previous?.servers ?? {})) setOwn(servers, name, record);

  const grouped = changesByServer(input.changes);
  for (const [name, observation] of Object.entries(history.servers)) {
    if (!recordableName(name)) continue;
    const prior = own(servers, name);
    const meta = input.meta.get(name);
    const changes = grouped.get(name);
    const events = prior?.events ?? [];
    setOwn(servers, name, {
      namespace: namespaceOf(name),
      remotes: meta?.remotes ?? prior?.remotes ?? lockedRemotes(input.locked(name)),
      packages: meta?.packages ?? prior?.packages ?? [],
      repository: meta !== undefined ? meta.repository : (prior?.repository ?? null),
      websiteUrl: meta !== undefined ? meta.websiteUrl : (prior?.websiteUrl ?? null),
      firstSeenAt: observation.firstSeenAt,
      lastCheckedAt: observation.lastCheckedAt,
      comparisons: observation.comparisons,
      driftEvents: observation.driftEvents,
      failing: failingOf(own(history.failures, name)),
      events: changes === undefined ? events : addEvent(events, eventFrom(input.at, changes)),
    });
  }

  return { version: RECORDS_VERSION, generatedAt: input.now.toISOString(), source: RECORDS_SOURCE, runs, servers: byKey(servers) };
}

export class RecordsError extends Error {}

/**
 * The record on disk, or nothing when there is none.
 *
 * One that is there and cannot be read stops the run before it starts. Read as empty, it would be
 * overwritten by one holding only today, published as the record, and never rebuilt: the backfill
 * runs only where there is no record. Deleted, the next scheduled run rebuilds it from the
 * branch's history, which holds every run's state.
 */
export async function readRecords(stateDir: string): Promise<Records | undefined> {
  let text: string;
  try {
    text = await readFile(join(stateDir, RECORDS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RecordsError(`${RECORDS_FILE} is not JSON. Restore it from the state branch's history, or delete it and the next run rebuilds it from that history.`);
  }
  const records = parsed as Partial<Records> | null;
  if (records === null || typeof records !== "object" || records.version !== RECORDS_VERSION || !Array.isArray(records.runs) || typeof records.servers !== "object" || records.servers === null) {
    throw new RecordsError(`${RECORDS_FILE} is not a version ${RECORDS_VERSION} change record. Restore it from the state branch's history, or delete it and the next run rebuilds it from that history.`);
  }
  const servers = Object.create(null) as Record<string, ServerRecord>;
  for (const [name, record] of Object.entries(records.servers)) setOwn(servers, name, record);
  return { ...(records as Records), servers };
}

/**
 * One line per run and per server: the file is valid JSON, a day's commit changes the lines of the
 * servers the run read rather than one line of several megabytes, and git stores it as that.
 */
export function serializeRecords(records: Records): string {
  const head = JSON.stringify({ version: records.version, generatedAt: records.generatedAt, source: records.source });
  const runs = records.runs.map((run) => JSON.stringify(run)).join(",\n");
  const servers = Object.keys(records.servers)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${JSON.stringify(records.servers[name])}`)
    .join(",\n");
  return `${head.slice(0, -1)},"runs":[\n${runs}\n],"servers":{\n${servers}\n}}\n`;
}

/** Written beside, then renamed over, so an interrupted run leaves the last good record. */
export async function writeRecords(path: string, records: Records): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serializeRecords(records), { encoding: "utf8", flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** How many events a record holds in all. */
export function eventCount(records: Records): number {
  let total = 0;
  for (const record of Object.values(records.servers)) total += record.events.length;
  return total;
}
