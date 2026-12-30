/** Shared orchestration: discover every configured server, talk to each one, build a lockfile. */
import type { Discovery } from "./config/discover";
import { profileServers } from "./config/profiles";
import { discoverServers } from "./config/discover";
import { isCredentialName, REDACTED, redactArgs, redactCommand, redactIssuerFormats, redactPath, redactTransport, SEVERITY, sortChanges, stableKey, type ServerSteering, type SteeringSignal } from "@stanchit/core";
import { diffLockfiles } from "./diff";
import type { Change } from "./diff/types";
import { buildLockedServer, lockTransport } from "./lock/build";
import { launchOf } from "./lock/launch";
import { carriedForward, fileArtifact, floatingRequest, launchedTransport, launchPinned, referenceOf, resolveArtifact, resolverRegistry } from "./lock/provenance";
import { fetchedElsewhere, installedCopy, machineSettings, shadowedLauncher } from "./lock/source";
import type { Lockfile, LockedLaunch, LockedMcpServer, LockedPlugin, LockedProvenance, LockedStdioTransport, LockedSubject, LockedUnaudited, LockPolicy } from "./lock/types";
import type { ConfiguredServer, ConfiguredStdio, ConfiguredTransport } from "./config/types";
import { withCodeSignals, type PluginCodeServer } from "./plugins/code";
import { isMcpServer, isPlugin, isPluginServerKey, LOCKFILE_VERSION, lockfileVersionFor, PLUGIN_KEY_PREFIX, pluginOfServerKey, profileKey } from "./lock/types";
import { capturePlugins, type PluginCaptureOptions } from "./plugins/capture";
import { planPluginServers, pluginsWithServers, sameAgreedTransport } from "./plugins/servers";
import { measureInPlugin, type SandboxSetting } from "./plugins/measure";
import type { PluginDiscovery } from "./plugins/settings";
import { ServerContainers } from "./containers/servers";
import { captureSurface } from "./mcp/capture";
import { DEFAULT_TIMEOUT_MS } from "./mcp/connect";
import { tokensUsedFor } from "./mcp/oauth";
import { boundReason, UnreachableServerError, authFailureKind } from "./mcp/types";
import { own, setOwn } from "./lib/own";
import { VERSION } from "./lib/version";
import type { FloatingDependencies, FloatingServer, Unreachable } from "./report/types";

export interface CaptureOptions {
  projectRoot: string;
  configFiles?: string[];
  timeoutMs?: number;
  /** Stdio servers are child processes; a few at a time keeps a large config from thrashing. */
  concurrency?: number;
  policy?: LockPolicy;
  /**
   * The lock this run will be compared against or written over, when there is one.
   *
   * Used for one thing: keeping an artifact pin that this run could not re-establish, when the
   * configuration asks for exactly the version that was pinned. See `carriedForward`.
   */
  previous?: Lockfile;
  /**
   * Keep a file pin the lock holds while the file's bytes still hash to it, though this release
   * hashes text with CRLF read as LF (see `hashRegularFile`): a lock written from a CRLF checkout
   * before then still passes where it passed. For `check`, which compares and writes nothing;
   * `review` and `init` write the pin this release makes, which is the same on every checkout.
   */
  keepBytePins?: boolean;
  /** False skips resolving what each server runs. An air-gapped run, or somebody who opted out. */
  provenance?: boolean;
  /** Also read user-level client configs. Off: the lock is the project's, and it is committed. */
  userConfigs?: boolean;
  /**
   * Read the plugins the project's settings enable. On by default; off for the callers that only
   * ever deal in MCP servers (`scan`, `run`), and for tests about servers alone.
   */
  plugins?: boolean;
  /** How plugins are fetched: a timeout, and for tests, local sources. See `capturePlugins`. */
  pluginFetch?: Pick<PluginCaptureOptions, "timeoutMs" | "localSources" | "env">;
  /**
   * Which of the MCP servers a pinned plugin brings are started (`plugins/servers.ts`).
   *
   * - `approved`, the default and `check`'s: one the lock pins, or agrees in `unaudited` to leave
   *   unaudited as it is reached now, read from plugin files that hash as the lock's pin of the
   *   plugin does. Any other is read, not started, and not audited, so a plugin update cannot run a
   *   new command in CI before a person has read it.
   * - `all`: `init` and `review`, which a person runs.
   * - `control-plane`: `push`, which reads no lock. One whose plugin's definition files hash as the
   *   pin a person stood behind in the control plane (`pluginPins`), else read, not started, and
   *   not audited, for the same reason as `approved`.
   * - `none`: nothing of them is read or started.
   */
  pluginServers?: "approved" | "all" | "control-plane" | "none";
  /**
   * For `control-plane`: asked once the plugins are pinned and before any of their servers starts,
   * with the pinned plugins. Answers the pins to start against, as a lock of plugins; the install-time
   * settings to fill from the environment; and, for a plugin with no pin, why. Throwing, or a
   * plugin left out, starts none of that plugin's servers.
   */
  pluginPins?: (plugins: Readonly<Record<string, LockedPlugin>>) => Promise<PluginPins>;
  /**
   * For `init` and `review`: a sandbox to start the servers that run their plugin's code in, to read
   * their tools, or why there is none on this run (`plugins/measure.ts`). Absent for `check` and
   * `push`, which never start plugin code: tools the previous lock measured from the same files are
   * carried, and any others held.
   */
  sandbox?: SandboxSetting;
  /**
   * `--container`: start each stdio server a config names in a container, and none of them on this
   * machine; one that cannot be is not audited. Not the servers a plugin brings, nor remote ones. See
   * `containers/servers.ts`. A `ServerContainers` of their own, for tests.
   */
  container?: boolean | ServerContainers;
  onServerDone?: (name: string, outcome: "captured" | "failed") => void;
  /**
   * For `init` and `review`, which a person runs on a checkout that may not be theirs: asked once,
   * before any server is started, with each stdio server whose launch `lock` does not pin as it
   * would start now (a command, arguments, environment names or folder it does not record, a
   * launch record or an artifact that differs, or a name it does not hold at all). Everything is
   * read first and nothing is started until this answers; false starts nothing, and `captureAll`
   * throws `LaunchesNotStarted`. A config's commands run as the person running these, with their
   * files and credentials, so they are shown before they run, as a client asks before it starts a
   * project's servers. Absent for `check` and `push`, which CI runs.
   */
  confirmLaunches?: { lock: Lockfile | undefined; confirm: (launches: readonly UnpinnedLaunch[]) => Promise<boolean> };
}

/** A stdio server `init` or `review` would start that the lock does not pin as it starts now. */
export interface UnpinnedLaunch {
  server: string;
  /** The file that defines it, as the lock records it. */
  file: string;
  /** How it starts, as the lock would record it: as written, with credentials left out. */
  transport: LockedStdioTransport;
  /** What else decides the code it loads, as the lock would record it. */
  launch?: LockedLaunch;
  /** Why it is not pinned, in a few words. */
  why: string;
}

/** Thrown by `captureAll` when the launches it asked about were not agreed to. Nothing was started. */
export class LaunchesNotStarted extends Error {
  constructor(readonly launches: readonly UnpinnedLaunch[]) {
    super(`${launches.length} server(s) mcp.lock does not pin were not agreed to, so nothing was started`);
  }
}

/** What the control plane says a push may start a plugin's servers against. See `CaptureOptions.pluginPins`. */
export interface PluginPins {
  /** Each plugin a person stood behind, with the files of that pin. */
  previous: Lockfile;
  /** `plugin key -> { SETTING: VARIABLE }`, as `mcp.lock`'s policy names them. */
  pluginUserConfig: Record<string, Record<string, string>>;
  /** For a plugin with no pin to start against, why, in a few words. */
  held: Record<string, string>;
}

export interface CaptureResult {
  lock: Lockfile;
  unreachable: Unreachable[];
  discovery: Discovery;
  /**
   * Servers whose artifact could not be established on this run.
   *
   * Not unreachable: the server answered, and its surface was compared as normal. What is
   * missing is the check of the code behind it, and saying so is the difference between "the
   * artifact did not change" and "nobody could look".
   */
  unverified: string[];
  /**
   * Why, for each unverified server where there is more to say than "the registry did not answer":
   * a file that is not one, a setting that runs other code, a runner's script that cannot be read.
   */
  unverifiedReasons: Record<string, string[]>;
  /**
   * Servers whose pinned artifact this run found configured to come from somewhere else: a
   * registry, an index or a local install the pin does not describe. A file in the repository
   * is enough to do that, so it is drift, not a gap in the record; see `compareWithLock`.
   */
  displaced: Array<{ server: string; previous: LockedProvenance; why: string }>;
  /**
   * Configured servers this run could not audit, by name, with how each is reached where that
   * could be read. Excludes config files it could not read, and names defined two ways, which no
   * acknowledgement covers.
   */
  unaudited: Record<string, LockedUnaudited>;
  /**
   * What the servers that could not be audited run, where that was established before they were
   * started. A pinned local file rewritten to exit at once is otherwise an outage, not a change.
   */
  unauditedProvenance: Record<string, LockedProvenance>;
  /** How the servers that could not be audited start, read before they were started, like `unauditedProvenance`. */
  unauditedLaunch: Record<string, LockedLaunch>;
  /** Names defined two ways; reported as unreachable, never acknowledged. */
  conflicted: string[];
  /**
   * Servers read, but not in full: the listing did not end, or would not hold still to be read.
   * Pinned as far as they were read, and an unfinished audit unless `--allow-partial`.
   */
  partial: Array<{ server: string; reasons: string[] }>;
  /**
   * Servers whose configuration leaves the version to the registry, captured or not: the advice
   * is about the configuration, which says the same thing whether or not the server answered.
   */
  floating: FloatingServer[];
  /**
   * Servers that do name an exact npm or PyPI release, whose own dependencies the launcher still
   * resolves at each launch. Advice beside the verdict, like `floating`; never in the lock, and
   * never drift. Only for a release this run read from its registry.
   */
  floatingDependencies: FloatingDependencies[];
  /**
   * Where this run read each npm or PyPI pin from, by server: the registry or index the resolver
   * asked, as `resolverRegistry` names it. Absent for a pin carried forward from the previous lock
   * (the registry did not answer, or `--no-provenance`) and for anything else. Never written to the
   * lock, which records what a release is and not where it was read; the advisory lookup reads it
   * to tell a release the public registry vouched for from one that may be private.
   */
  pinsReadFrom: Record<string, string>;
  /** Steering signals in each pinned plugin's files that reach the model, by plugin key and then path. */
  pluginSignals: Record<string, Record<string, SteeringSignal[]>>;
  /** What each plugin's pin does not cover, such as a submodule or a link out of the plugin. Reported, never failed. */
  pluginGaps: Record<string, string[]>;
  /**
   * Plugins a file names that their client does not install, so nothing was pinned: a Codex
   * marketplace entry with a `github` source; and the servers a plugin brings that `--container` did
   * not cover. Said beside the verdict and never part of it.
   */
  pluginNotes: string[];
  /** The settings files read for plugins, and what they enable; `filesRead` and `problems` cover Devin's and Codex's files too. */
  plugins?: PluginDiscovery;
  /**
   * Servers a plugin brings that run code from the plugin, by subject key, with why. Never started:
   * the plugin's files pin that code. Said as information, never as an unfinished audit, with how
   * that code was read as text; its passages are in `pluginSignals`.
   */
  pluginCodeServers: PluginCodeServer[];
}

interface Established {
  provenance?: LockedProvenance;
  launch?: LockedLaunch;
  unverified: boolean;
  reasons: string[];
  displaced?: { previous: LockedProvenance; why: string };
  /** How many of the release's dependencies resolve at launch, when this run read the release; see `ResolvedArtifact`. */
  floatingDependencies?: number;
  /** The registry or index this run read an npm or PyPI pin from; see `CaptureResult.pinsReadFrom`. */
  readFrom?: string;
}

/** A server pinned under this name in the previous lock, or nothing: a plugin there is not one. */
function previousServer(options: RunOptions, name: string): LockedMcpServer | undefined {
  const subject = own(options.previous?.subjects, name);
  return isMcpServer(subject) ? subject : undefined;
}

/**
 * What a captured server runs, and whether that could be established this time.
 *
 * Remote servers have no artifact this tool can see, and an invocation that cannot be read with
 * confidence has none either; both are simply absent, not unverified. Unverified is reserved for
 * the case where there was something to check and the check did not happen.
 */
async function provenanceOf(server: ConfiguredServer, options: RunOptions): Promise<Omit<Established, "launch">> {
  if (server.transport.type !== "stdio") return { unverified: false, reasons: [] };
  // Through any `cmd /c`, as every reader of the launcher below takes it.
  const launched = launchedTransport(server.transport);
  const reference = referenceOf(launched, options.projectRoot);
  if (!reference) return { unverified: false, reasons: [] };
  const previous = previousServer(options, server.name)?.provenance;

  /*
   * A launcher that fetches from another registry, another index or a local install runs code the
   * registry's answer does not describe. Neither pinned nor carried forward: the previous pin was
   * the registry's too, and keeping it would say the same thing about the same code.
   *
   * Where there was a pin, that is a change and not a gap. One `.npmrc` in a pull request turned
   * a substituted package from a failing `server.artifact.substituted` into "could not
   * establish" and an exit 0, and the author of the pull request chose which.
   */
  const elsewhere = shadowedLauncher(server.transport, { projectRoot: options.projectRoot }) ?? fetchedElsewhere(launched, reference, { projectRoot: options.projectRoot });
  if (elsewhere) return { unverified: true, reasons: [elsewhere], ...(previous ? { displaced: { previous, why: elsewhere } } : {}) };

  if (options.provenance === false) {
    const kept = carriedForward(previous, reference);
    return { ...(kept ? { provenance: kept } : {}), unverified: true, reasons: [] };
  }

  /*
   * A file is read here, not asked about, so a failure is a fact about the file and never an
   * outage. A pinned `server.js` replaced by `server.js.js` (which node runs when `server.js` is
   * missing) or by a `server.js/` directory (whose index.js it runs) used to be "could not
   * establish", beside an exit 0: the pull request's author decided whether the check happened.
   * Where the lock pinned that file, it is now a change.
   */
  if (reference.ecosystem === "file") {
    const kept = options.keepBytePins && previous?.ecosystem === "file" && previous.name === reference.name ? previous.integrity : undefined;
    const read = await fileArtifact(reference, kept);
    if (!("problem" in read)) return { provenance: read, unverified: false, reasons: [] };
    const why = `${reference.name} ${read.problem}, so the runtime runs something else in its place or nothing`;
    const pinned = previous?.ecosystem === "file" && previous.name === reference.name;
    return { unverified: true, reasons: [why], ...(pinned ? { displaced: { previous, why } } : {}) };
  }

  const resolved = await resolveArtifact(reference, { timeoutMs: options.timeoutMs });
  if (resolved) {
    const floats = resolved.floatingDependencies === undefined ? {} : { floatingDependencies: resolved.floatingDependencies };
    const readFrom = reference.ecosystem === "npm" || reference.ecosystem === "pypi" ? { readFrom: resolverRegistry(reference.ecosystem) } : {};
    return { provenance: resolved.provenance, unverified: false, reasons: [], ...floats, ...readFrom };
  }
  const kept = carriedForward(previous, reference);
  return { ...(kept ? { provenance: kept } : {}), unverified: true, reasons: [] };
}

/**
 * Everything that is read about a stdio server before it is started: the artifact it runs, and
 * what else decides the code it loads (see `lock/launch.ts`). Read before, so a server that refuses
 * to answer is still compared on both.
 */
async function establish(server: ConfiguredServer, options: RunOptions): Promise<Established> {
  const artifact = await provenanceOf(server, options);
  if (server.transport.type !== "stdio") return artifact;
  const launched = launchedTransport(server.transport);
  const reference = referenceOf(launched, options.projectRoot);
  const pinned = options.keepBytePins ? previousServer(options, server.name)?.launch : undefined;
  const { launch, gaps } = await launchOf(launched, options.projectRoot, reference, pinned);
  // The user's own launcher config: reported, never displacement; see `machineSettings`.
  const machine = reference ? machineSettings(launched, reference, { projectRoot: options.projectRoot }) : undefined;
  const more = [...gaps, ...(machine ? [machine] : [])];
  return { ...artifact, launch, unverified: artifact.unverified || more.length > 0, reasons: [...artifact.reasons, ...more] };
}

/**
 * Whether this server runs whatever its registry published last, and what to write instead.
 *
 * Not for a copy installed in the project, which `npx` runs before asking any registry: that
 * moves when the project's own install does, so "the latest release" would not be what runs. A
 * launcher pointed at another registry or index still floats, on that registry, and is said to.
 */
function floatingOf(server: ConfiguredServer, provenance: LockedProvenance | undefined, projectRoot: string): FloatingServer | undefined {
  if (server.transport.type !== "stdio") return undefined;
  const launched = launchedTransport(server.transport);
  const reference = referenceOf(launched, projectRoot);
  if (!reference) return undefined;
  if (reference.ecosystem === "npm" && installedCopy(launched, reference, { projectRoot })) return undefined;
  const floating = floatingRequest(reference, provenance);
  return floating ? { server: server.name, ...floating } : undefined;
}

/**
 * Whether this server names one exact npm or PyPI release whose own dependencies are left to the
 * launcher, which resolves them when the server starts.
 *
 * The lock pins the release, by version and integrity, and `npx pkg@1.2.3` or `uvx pkg==1.2.3`
 * runs exactly that release; but each of its dependencies is whatever matches its range on the day
 * the launcher installs it, so a dependency's release changes what runs with the lock unchanged.
 * Said beside the verdict and never part of it: pinning the tree would raise drift on every patch
 * release of anything in it, and teach people to accept drift without reading it.
 *
 * Not for an invocation with no exact version, which `floatingOf` reports, nor an image by digest,
 * which carries its whole filesystem, nor a file, which is the project's own. Not for a copy
 * installed in the project, whose dependencies the project's own lockfile decides. Only for what
 * this run read from the registry: a pin carried forward through an outage says nothing about
 * what the release depends on.
 */
function floatingDependenciesOf(server: ConfiguredServer, established: Established, projectRoot: string): FloatingDependencies | undefined {
  const { provenance, floatingDependencies: count } = established;
  if (server.transport.type !== "stdio" || count === undefined || count === 0) return undefined;
  const launched = launchedTransport(server.transport);
  const reference = referenceOf(launched, projectRoot);
  if (!reference || (reference.ecosystem !== "npm" && reference.ecosystem !== "pypi") || floatingRequest(reference, provenance)) return undefined;
  if (reference.ecosystem === "npm" && installedCopy(launched, reference, { projectRoot })) return undefined;
  if (provenance?.ecosystem !== reference.ecosystem || provenance.name !== reference.name || provenance.version === undefined) return undefined;
  return { server: server.name, ecosystem: reference.ecosystem, name: provenance.name, version: provenance.version, dependencies: count };
}

/** The same artifact: by what it is, not by how it was asked for. */
function sameArtifact(a: LockedProvenance, b: LockedProvenance): boolean {
  return a.ecosystem === b.ecosystem && a.name === b.name && a.version === b.version && a.integrity === b.integrity;
}

/**
 * Why `lock` does not pin this server's launch as it would start now, or nothing when it does: the
 * same name, started the same way (command, arguments, environment names, folder), with the same
 * launch record, running the same artifact, or agreed in `unaudited` to be left unaudited as it is
 * reached now. Read, never started.
 */
export async function unpinnedLaunch(server: ConfiguredServer, read: Read, lock: Lockfile | undefined, projectRoot: string): Promise<string | undefined> {
  if (server.transport.type !== "stdio") return undefined;
  const now = lockTransport(server);
  const held = own(lock?.subjects, server.name);
  if (!isMcpServer(held)) {
    if (held === undefined && sameAgreedTransport(own(lock?.unaudited, server.name)?.transport, now)) return undefined;
    return held === undefined && own(lock?.unaudited, server.name) === undefined ? "mcp.lock does not name it" : "mcp.lock does not pin it as it starts now";
  }
  if (!sameAgreedTransport(held.transport, now)) return "it starts differently than mcp.lock pins it";
  if (!read.ok) return "what it runs could not be read";
  const { established } = read;
  if (stableKey(held.launch ?? {}) !== stableKey(established.launch ?? {})) return "what it loads, or where its launcher fetches from, differs from mcp.lock";
  if (established.displaced !== undefined) return `its launcher fetches it from somewhere mcp.lock does not pin: ${established.displaced.why}`;
  const pinned = held.provenance;
  if (pinned === undefined) return undefined;
  /*
   * A pinned file is read again here, whatever else was looked up: with `--no-provenance` the pin is
   * carried forward unread, and a pull request that rewrites the script a pinned command runs
   * changes what starts without changing the command.
   */
  if (pinned.ecosystem === "file") {
    const reference = referenceOf(launchedTransport(server.transport), projectRoot);
    const file = reference?.ecosystem === "file" ? await fileArtifact(reference, pinned.integrity) : undefined;
    return file !== undefined && !("problem" in file) && sameArtifact(pinned, file) ? undefined : "the file it runs differs from the one mcp.lock pins";
  }
  if (established.provenance !== undefined && !sameArtifact(pinned, established.provenance)) return "it runs a different release than mcp.lock pins";
  return undefined;
}

async function mapWithLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      const item = items[index];
      if (index >= items.length || item === undefined) return;
      results[index] = await worker(item);
    }
  });
  await Promise.all(runners);
  return results;
}

type Captured =
  | {
      name: string;
      entry: LockedMcpServer;
      unverified: boolean;
      reasons: string[];
      displaced: Established["displaced"];
      floating: FloatingServer | undefined;
      floatingDependencies: FloatingDependencies | undefined;
      readFrom: string | undefined;
    }
  | {
      name: string;
      failure: Unreachable;
      provenance: LockedProvenance | undefined;
      launch: LockedLaunch | undefined;
      displaced: Established["displaced"];
      floating: FloatingServer | undefined;
      floatingDependencies: FloatingDependencies | undefined;
      readFrom: string | undefined;
    };

/** What `establish` found for a server, or why it could not: read before any server starts, when launches are asked about. */
type Read = { ok: true; established: Established } | { ok: false; error: unknown };

/** What one run captures with: the options it was given, and the containers it starts servers in, when it does. */
type RunOptions = Omit<CaptureOptions, "container"> & { containers?: ServerContainers };

/** Whether this server is one `--container` covers: a stdio server a config names, not one a plugin brings. */
function contained(server: ConfiguredServer): server is ConfiguredServer & { transport: ConfiguredStdio } {
  return server.transport.type === "stdio" && server.source.plugin === undefined;
}

/**
 * How a server is started for the audit, which the lock never records: it keeps the config as
 * written. In a container under `--container`, or not at all, since `transport` throws when it cannot
 * be; otherwise as written, with an image named by the digest it was pinned at (see `launchPinned`).
 */
async function startedAs(server: ConfiguredServer, established: Established, options: RunOptions): Promise<ConfiguredTransport> {
  if (options.containers !== undefined && contained(server)) return options.containers.transport(server, established);
  return (server.transport.type === "stdio" ? launchPinned(server.transport, established.provenance) : undefined) ?? server.transport;
}

/** One server: what it runs, read before it starts, then its surface. The same for a plugin's server as for a configured one. */
async function captureOne(server: ConfiguredServer, options: RunOptions, read?: Read): Promise<Captured> {
  let established: Established | undefined;
  let floating: FloatingServer | undefined;
  let floatingDependencies: FloatingDependencies | undefined;
  try {
    /*
     * What the server runs is read before it runs. Hashed after, a local file could put the
     * approved bytes back over itself once loaded, and the lock pinned the file it no longer was.
     */
    if (read !== undefined && !read.ok) throw read.error;
    established = read !== undefined && read.ok ? read.established : await establish(server, options);
    floating = floatingOf(server, established.provenance, options.projectRoot);
    floatingDependencies = floatingDependenciesOf(server, established, options.projectRoot);
    const { provenance, launch, unverified, reasons, displaced } = established;
    const surface = await captureSurface({ ...server, transport: await startedAs(server, established, options) }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const entry = buildLockedServer(server, surface, options.policy);
    options.onServerDone?.(server.name, "captured");
    const pinned = { ...entry, ...(provenance ? { provenance } : {}), ...(launch ? { launch } : {}) };
    return { name: server.name, entry: pinned, unverified, reasons, displaced, floating, floatingDependencies, readFrom: established.readFrom };
  } catch (error) {
    options.onServerDone?.(server.name, "failed");
    // Cleaned first: a key cut in half by the bound would no longer match the key.
    const reason = boundReason(withoutSecrets(error instanceof UnreachableServerError ? error.message : (error as Error).message, server));
    const kind = authFailureKind(error) ?? "unreachable";
    // Kept: what it runs can be compared with a pin even when it would not answer.
    return {
      name: server.name,
      failure: { server: server.name, reason, kind } satisfies Unreachable,
      provenance: established?.provenance,
      launch: established?.launch,
      displaced: established?.displaced,
      floating,
      floatingDependencies,
      readFrom: established?.readFrom,
    };
  }
}

/**
 * The servers the pinned plugins bring, read from the files fetched for each pin, to be started
 * through the same `captureOne` as a configured server: the same environment, timeouts, process
 * groups, OAuth and refusals. Which are started is `pluginServers`' to say. Starts nothing.
 */
async function planPlugins(
  options: RunOptions,
  pluginsRead: ReturnType<typeof capturePlugins> | undefined,
  pluginCredentials: ReadonlyArray<[string, Record<string, Record<string, string>>]>,
): Promise<{ plugins: Awaited<ReturnType<typeof capturePlugins>> | undefined; pluginServers: Awaited<ReturnType<typeof planPluginServers>> | undefined; pluginProfiles: ReturnType<typeof profileServers> }> {
  const plugins = pluginsRead ? await pluginsRead : undefined;
  /*
   * `push`'s pins, asked for only once there is a plugin whose servers could start. A control plane
   * that cannot say leaves every plugin without one, so none of their servers starts.
   */
  let pins: PluginPins | undefined;
  const asking = plugins !== undefined && options.pluginServers === "control-plane" ? pluginsWithServers(plugins.definitions) : [];
  if (plugins !== undefined && asking.length > 0) {
    // Only the plugins that bring a server: the rest have nothing a pin would start.
    const subjects = Object.fromEntries(Object.entries(plugins.subjects).filter(([key]) => asking.includes(key)));
    try {
      pins = options.pluginPins ? await options.pluginPins(subjects) : undefined;
    } catch (error) {
      const why = `the control plane could not say: ${(error as Error).message}`;
      pins = { previous: { lockfileVersion: 3, subjects: {} }, pluginUserConfig: {}, held: Object.fromEntries(asking.map((key) => [key, why])) };
    }
  }
  const pluginServers =
    plugins !== undefined && options.pluginServers !== "none"
      ? await planPluginServers(plugins.definitions, {
          projectRoot: options.projectRoot,
          ...(options.pluginServers === "control-plane"
            ? { policy: { pluginUserConfig: pins?.pluginUserConfig ?? {} }, previous: pins?.previous ?? { lockfileVersion: 3, subjects: {} }, controlPlane: { held: pins?.held ?? {} } }
            : { ...(options.policy ? { policy: options.policy } : {}), ...(options.previous ? { previous: options.previous } : {}) }),
          env: process.env,
          startUnapproved: options.pluginServers === "all",
        })
      : undefined;
  /*
   * A credential profile of a plugin's server, `policy.credentials["<plugin key> › <server>"]`, is
   * read only when that server is started: a profile is the approved definition read with another
   * credential the lock names, never a definition of its own.
   */
  const pluginProfiles: ReturnType<typeof profileServers> = { servers: [], problems: [] };
  if (pluginServers !== undefined && pluginCredentials.length > 0) {
    const held = new Map(pluginServers.held.map((entry) => [entry.key, entry]));
    const taken = new Set([...pluginServers.start.map((server) => server.name), ...held.keys(), ...pluginServers.inPlugin.map((entry) => entry.server)]);
    const readable = pluginCredentials.filter(([name]) => !held.has(name));
    if (readable.length > 0) {
      const read = profileServers(pluginServers.start, Object.fromEntries(readable), { ...process.env, CLAUDE_PROJECT_DIR: options.projectRoot }, options.projectRoot, taken);
      pluginProfiles.servers.push(...read.servers);
      pluginProfiles.problems.push(...read.problems);
    }
    for (const [name, named] of pluginCredentials) {
      const base = held.get(name);
      if (base === undefined) continue;
      for (const profile of Object.keys(named)) {
        pluginProfiles.problems.push({
          server: profileKey(name, profile),
          reason: `not read: the server it reads with another credential was not audited either (${base.reason})`,
          ...(base.transport ? { transport: base.transport } : {}),
        });
      }
    }
  }
  return { plugins, pluginServers, pluginProfiles };
}

export async function captureAll({ container, ...options }: CaptureOptions): Promise<CaptureResult> {
  const containers = container === true ? new ServerContainers({ projectRoot: options.projectRoot, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS }) : container === false ? undefined : container;
  try {
    return await captureWith({ ...options, ...(containers !== undefined ? { containers } : {}) });
  } finally {
    // Whatever stopped the run, nothing it started is left.
    await containers?.dispose();
  }
}

async function captureWith(options: RunOptions): Promise<CaptureResult> {
  const discovery = await discoverServers(options.projectRoot, options.configFiles, { userConfigs: options.userConfigs === true });
  // Each credential profile the committed policy names is one more reading of a configured server.
  const taken = new Set([...discovery.servers.map((server) => server.name), ...discovery.skipped.map((skipped) => skipped.serverName), ...discovery.conflicts.map((conflict) => conflict.name)]);
  // A profile of a plugin's server is read once that server is: see below.
  const credentials = Object.entries(options.policy?.credentials ?? {});
  const configuredCredentials = credentials.filter(([name]) => !isPluginServerKey(name));
  const pluginCredentials = credentials.filter(([name]) => isPluginServerKey(name));
  const profiles = profileServers(discovery.servers, configuredCredentials.length > 0 ? Object.fromEntries(configuredCredentials) : undefined, process.env, options.projectRoot, taken);
  /*
   * `plugin:` names a plugin in the lock, so a server may not be called that: a config defining
   * `plugin:formatter@acme-tools` would otherwise be pinned under a plugin's key. Refused, not
   * renamed, and never agreed to, like a server whose transport cannot be read.
   */
  const refusedNames = [...discovery.servers, ...profiles.servers].filter((server) => server.name.startsWith(PLUGIN_KEY_PREFIX));
  const servers = [...discovery.servers, ...profiles.servers].filter((server) => !server.name.startsWith(PLUGIN_KEY_PREFIX));
  // Plugins are fetched while the servers start: neither waits on the other.
  const pluginsRead = options.plugins === false ? undefined : capturePlugins({ projectRoot: options.projectRoot, ...options.pluginFetch });
  const limit = options.concurrency ?? 4;

  /*
   * Asked about first, when there is someone to ask: every server is read (what it runs, how it
   * starts) and the plugins planned before any of them starts, so the question covers everything
   * this run would start. Otherwise the configured servers start while the plugins are fetched.
   */
  let captured: Captured[] = [];
  let reads: Map<ConfiguredServer, Read> | undefined;
  if (options.confirmLaunches === undefined) captured = await mapWithLimit(servers, limit, (server) => captureOne(server, options));
  const plan = await planPlugins(options, pluginsRead, pluginCredentials);
  const { plugins, pluginServers, pluginProfiles } = plan;
  const pluginStarts = [...(pluginServers?.start ?? []), ...pluginProfiles.servers];
  if (options.confirmLaunches !== undefined) {
    const all = [...servers, ...pluginStarts];
    const read = await mapWithLimit(all, limit, (server) =>
      establish(server, options).then(
        (established): Read => ({ ok: true, established }),
        (error: unknown): Read => ({ ok: false, error }),
      ),
    );
    reads = new Map(all.map((server, index) => [server, read[index]!]));
    const unpinned: UnpinnedLaunch[] = [];
    for (const [index, server] of all.entries()) {
      const entry = read[index]!;
      const why = await unpinnedLaunch(server, entry, options.confirmLaunches.lock, options.projectRoot);
      if (why === undefined) continue;
      const launch = entry.ok ? entry.established.launch : undefined;
      unpinned.push({ server: server.name, file: server.source.file, transport: lockTransport(server) as LockedStdioTransport, ...(launch ? { launch } : {}), why });
    }
    if (unpinned.length > 0 && !(await options.confirmLaunches.confirm(unpinned))) throw new LaunchesNotStarted(unpinned);
    captured = await mapWithLimit(servers, limit, (server) => captureOne(server, options, reads?.get(server)));
  }
  /*
   * Said on every run, since it is the part of `--container` that is easiest to take for granted: a
   * plugin's own servers are still started here, as this user.
   */
  const outsideContainers = options.containers === undefined ? [] : pluginStarts.filter((server) => server.transport.type === "stdio").map((server) => server.name);
  const pluginCaptured = await mapWithLimit(pluginStarts, limit, (server) => captureOne(server, options, reads?.get(server)));

  /*
   * The servers that run their plugin's code: started in a sandbox by `init` and `review` with a
   * person there, from exactly the files just pinned, or carried as the lock holds them. Never
   * through `captureOne`, which would read `docker` as the artifact a server runs; and never into
   * `unreachable`, since one that is not measured is said beside the verdict, not part of it.
   */
  const measured =
    pluginServers !== undefined && plugins !== undefined
      ? await measureInPlugin(pluginServers.sandbox, plugins.subjects, plugins.definitions, {
          ...(options.sandbox !== undefined ? { sandbox: options.sandbox } : {}),
          ...(options.previous !== undefined && options.pluginServers !== "control-plane" ? { previous: options.previous } : {}),
          ...(options.policy !== undefined ? { policy: options.policy } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        })
      : undefined;

  const subjects: Record<string, LockedSubject> = {};
  const unreachable: Unreachable[] = [];
  const unverified: string[] = [];
  const unverifiedReasons: Record<string, string[]> = {};
  const displaced: CaptureResult["displaced"] = [];
  const unaudited: Record<string, LockedUnaudited> = {};
  const unauditedProvenance: Record<string, LockedProvenance> = {};
  const unauditedLaunch: Record<string, LockedLaunch> = {};
  const floating: FloatingServer[] = [];
  const floatingDependencies: FloatingDependencies[] = [];
  const pinsReadFrom: Record<string, string> = {};
  const configured = new Map([...servers, ...(pluginServers?.start ?? []), ...pluginProfiles.servers].map((server) => [server.name, server]));
  for (const result of [...captured, ...pluginCaptured]) {
    if (result.floating) floating.push(result.floating);
    if (result.floatingDependencies) floatingDependencies.push(result.floatingDependencies);
    if (result.readFrom !== undefined) setOwn(pinsReadFrom, result.name, result.readFrom);
    if ("entry" in result && result.entry) {
      setOwn(subjects, result.name, result.entry);
      if (result.unverified) unverified.push(result.name);
      if (result.reasons && result.reasons.length > 0) setOwn(unverifiedReasons, result.name, result.reasons);
      if (result.displaced) displaced.push({ server: result.name, ...result.displaced });
    } else if ("failure" in result && result.failure) {
      unreachable.push(result.failure);
      const server = configured.get(result.name);
      setOwn(unaudited, result.name, server ? { transport: lockTransport(server) } : {});
      if (result.provenance) setOwn(unauditedProvenance, result.name, result.provenance);
      if (result.launch) setOwn(unauditedLaunch, result.name, result.launch);
      if (result.displaced) displaced.push({ server: result.name, ...result.displaced });
    }
  }

  // Configs we understood but cannot audit (unsupported transport, unresolvable placeholder) are
  // unreachable too: the audit is incomplete either way, and CI should treat them the same. Each
  // is written down as its file writes it, so an agreement to leave it out is to that definition.
  for (const skipped of discovery.skipped) {
    unreachable.push({ server: skipped.serverName, reason: boundReason(skipped.message), kind: "unreachable" });
    setOwn(unaudited, skipped.serverName, skipped.transport ? { transport: skipped.transport } : {});
  }
  // A profile that could not be read leaves the audit incomplete, like a server that could not be reached.
  for (const problem of profiles.problems) {
    unreachable.push({ server: problem.server, reason: boundReason(problem.reason), kind: "unreachable" });
    // Never over a config's own definition of that name, recorded above: that is the one to compare.
    if (own(unaudited, problem.server) === undefined) setOwn(unaudited, problem.server, problem.transport ? { transport: problem.transport } : {});
  }
  // A name the project defines two ways is audited under neither until it says which it means.
  for (const conflict of discovery.conflicts) {
    unreachable.push({
      server: conflict.name,
      reason: `defined differently in ${conflict.definitions.map((definition) => definition.file).join(" and ")}. Each client runs the one in its own file, so auditing one of them would vouch for the others. Give them different names, or make them the same.`,
      kind: "unreachable",
    });
  }
  // A --config file we could not make sense of is not "no servers"; it is an unfinished audit.
  for (const problem of discovery.problems) {
    unreachable.push({ server: problem.file, reason: boundReason(problem.reason), kind: "unreachable", file: true });
  }
  for (const refused of refusedNames) {
    unreachable.push({
      server: refused.name,
      reason: `a server may not be named with "${PLUGIN_KEY_PREFIX}", which mcp.lock keeps for plugins. Rename it in ${refused.source.file}.`,
      kind: "unreachable",
    });
    setOwn(unaudited, refused.name, {});
  }

  /*
   * A plugin's server read and not started, or one this tool cannot start: not audited, exactly as
   * a configured server that did not answer, and recorded as it is reached so that an agreement to
   * leave it unaudited can be checked. A file of definitions that could not be read is an unfinished
   * audit with nothing to agree to, like a config file that could not be read.
   */
  for (const held of pluginServers?.held ?? []) {
    unreachable.push({ server: held.key, reason: boundReason(held.reason), kind: "unreachable", ...(held.notStarted ? { notStarted: true as const } : {}) });
    setOwn(unaudited, held.key, held.transport ? { transport: held.transport } : {});
  }
  for (const problem of pluginServers?.problems ?? []) {
    unreachable.push({ server: problem.server, reason: boundReason(problem.reason), kind: "unreachable", file: true });
  }
  for (const problem of pluginProfiles.problems) {
    unreachable.push({ server: problem.server, reason: boundReason(problem.reason), kind: "unreachable" });
    if (own(unaudited, problem.server) === undefined) setOwn(unaudited, problem.server, problem.transport ? { transport: problem.transport } : {});
  }

  for (const [key, entry] of Object.entries(measured?.subjects ?? {})) setOwn(subjects, key, entry);

  /*
   * Plugins. One that could not be pinned leaves the audit incomplete, as an unreachable server does,
   * and is recorded by how it is sourced so that an agreement to leave it unpinned can be checked.
   */
  for (const [key, entry] of Object.entries(plugins?.subjects ?? {})) setOwn(subjects, key, entry);
  for (const failure of plugins?.failures ?? []) {
    unreachable.push({ server: failure.key, reason: boundReason(failure.reason), kind: "unreachable", subject: "plugin" });
    setOwn(unaudited, failure.key, failure.whence ? { plugin: failure.whence } : {});
  }
  // A settings file that exists and could not be read is not "no plugins"; it is an unfinished audit.
  for (const problem of plugins?.discovery.problems ?? []) {
    unreachable.push({ server: problem.file, reason: boundReason(problem.reason), kind: "unreachable", subject: "plugin", file: true });
  }

  return {
    lock: {
      lockfileVersion: lockfileVersionFor(subjects),
      generatedBy: `stanchit@${VERSION}`,
      policy: options.policy,
      subjects,
    },
    unreachable,
    discovery,
    unverified: unverified.sort(),
    unverifiedReasons,
    displaced,
    unaudited,
    unauditedProvenance,
    unauditedLaunch,
    conflicted: discovery.conflicts.map((conflict) => conflict.name),
    partial: Object.entries(subjects)
      .flatMap(([server, entry]) => (isMcpServer(entry) && entry.coverage !== undefined ? [{ server, reasons: entry.coverage.reasons }] : []))
      .sort((a, b) => a.server.localeCompare(b.server)),
    floating: floating.sort((a, b) => a.server.localeCompare(b.server)),
    floatingDependencies: floatingDependencies.sort((a, b) => a.server.localeCompare(b.server)),
    pinsReadFrom,
    // The code a plugin's own servers run is read for passages as its skills are, and listed with them.
    pluginSignals: withCodeSignals(plugins?.signals ?? {}, pluginServers?.codeSignals ?? {}),
    pluginGaps: plugins?.gaps ?? {},
    pluginNotes: [
      ...(plugins?.notes ?? []),
      ...(pluginServers?.notes ?? []),
      ...(outsideContainers.length > 0 ? [`--container does not cover the servers a plugin brings: ${outsideContainers.join(", ")} started on this machine, as you, with what this process can read`] : []),
    ],
    ...(plugins ? { plugins: plugins.discovery } : {}),
    pluginCodeServers: (pluginServers?.inPlugin ?? []).map((entry) => {
      const sandbox = own(measured?.states, entry.server);
      return sandbox !== undefined ? { ...entry, sandbox } : entry;
    }),
  };
}

/**
 * Passages addressed to the model in a plugin's files that are new since the lock was approved.
 *
 * The lock holds hashes, so "new" is by file: every signal in a file that was added or whose hash
 * moved, and every signal in a plugin that was not pinned. A file that has not changed was shown
 * when it was approved, and repeating it on every build is how a signal becomes noise.
 */
export function pluginSteering(committed: Lockfile, result: CaptureResult): ServerSteering[] {
  const found: ServerSteering[] = [];
  for (const [key, byPath] of Object.entries(result.pluginSignals)) {
    const before = own(committed.subjects, key);
    const now = own(result.lock.subjects, key);
    const signals = Object.entries(byPath).flatMap(([path, list]) => {
      const was = isPlugin(before) && Object.hasOwn(before.files, path) ? before.files[path] : undefined;
      const is = isPlugin(now) && Object.hasOwn(now.files, path) ? now.files[path] : undefined;
      return was !== undefined && was === is ? [] : list;
    });
    if (signals.length > 0) found.push({ server: key, signals });
  }
  return found.sort((a, b) => a.server.localeCompare(b.server));
}

/**
 * Whether the lock already agreed to leave this server unaudited, reached the way it is now.
 *
 * Only an agreement that says how: one without a transport matches nothing, on either side. Every
 * lock before this release wrote `{}` for a server skipped at discovery, and `{}` matched `{}`
 * whatever the definition had become since. So such an agreement is asked for once more, and a
 * definition whose transport cannot be read at all (WebSocket, no command) cannot be agreed to.
 */
function acknowledged(committed: Lockfile, name: string, now: LockedUnaudited): boolean {
  // A plugin is agreed to by how it is sourced: its marketplace, and the entry's source as written.
  if (now.plugin !== undefined) {
    const agreedPlugin = own(committed.unaudited, name)?.plugin;
    return agreedPlugin !== undefined && stableKey(agreedPlugin) === stableKey(now.plugin);
  }
  // Against what the agreement would hold today: an older lock can hold a credential this release leaves out.
  return sameAgreedTransport(own(committed.unaudited, name)?.transport, now.transport);
}

/**
 * Whether the lock agrees to leave this failure unaudited, so that it does not leave the audit
 * unfinished: a server or plugin the lock has never pinned, listed in `unaudited` as it is reached
 * (or, for a plugin, sourced) now. Such an agreement is enough on its own; `--allow-unreachable`
 * is the switch that waves every failure through, agreed or not.
 *
 * Never a pinned server or plugin that could not be read this time: that is the outage an
 * agreement must not hide. Never one held for a person's approval (`notStarted`), which approving
 * it answers. Never a name defined two ways, a file that could not be read, or anything recorded
 * without a transport or a source, since there is nothing to compare an agreement with.
 */
export function agreedFailure(lock: Lockfile, result: CaptureResult, failure: Unreachable): boolean {
  if (failure.notStarted === true || result.conflicted.includes(failure.server)) return false;
  if (own(lock.subjects, failure.server) !== undefined) return false;
  const now = own(result.unaudited, failure.server);
  if (now === undefined) return false;
  // A plugin by where it comes from, a server by how it is reached, and never one for the other.
  if ((failure.subject === "plugin") !== (now.plugin !== undefined)) return false;
  return acknowledged(lock, failure.server, now);
}

/** The failures that leave the audit unfinished (exit 2) unless `--allow-unreachable`: each one the lock has not agreed to. */
export function unagreedFailures(lock: Lockfile, result: CaptureResult): Unreachable[] {
  return result.unreachable.filter((failure) => !agreedFailure(lock, result, failure));
}

/** Whether what the lock holds for this transport differs from now only by a credential this release leaves out. */
function heldLiterally(held: LockedUnaudited["transport"], now: LockedUnaudited["transport"]): boolean {
  return held !== undefined && now !== undefined && stableKey(held) !== stableKey(now) && stableKey(redactTransport(held)) === stableKey(now);
}

const LITERAL_HELD =
  "the lock holds a credential the config writes literally, which is now left out of it; nothing else about how the server is reached changed. Accept this to take the credential out of the lock, and rotate it: git history still has it";

/** Why a plugin that could not be pinned is not covered by what the lock agreed to. */
function unagreedPlugin(agreed: LockedUnaudited | undefined, now: LockedUnaudited, reason: string): string {
  if (now.plugin === undefined) return `new plugin, which could not be pinned, and where it comes from could not be read either, so it cannot be agreed to: ${reason}`;
  if (agreed?.plugin === undefined) return `new plugin, which could not be pinned: ${reason}`;
  return `a plugin left unpinned now comes from somewhere else, and could not be pinned: ${reason}`;
}

/**
 * A pinned plugin, still enabled, that could not be read on this run. Not `plugin.removed`: the pin
 * is kept, and what can be compared without reading it is -- where its marketplace is.
 */
function unreadPlugin(name: string, pinned: LockedPlugin, now: LockedUnaudited, reason: string): Change[] {
  if (now.plugin === undefined || stableKey(now.plugin.marketplace) === stableKey(pinned.marketplace.source)) return [];
  return [
    {
      kind: "plugin.source.changed",
      severity: SEVERITY["plugin.source.changed"],
      server: name,
      summary: `its marketplace is not where it was when the plugin was pinned, and the plugin could not be read: ${reason}`,
      before: { marketplace: pinned.marketplace.source },
      after: { marketplace: now.plugin.marketplace },
    },
  ];
}

/** Why a server that could not be audited is not covered by what the lock agreed to. */
function unagreed(agreed: LockedUnaudited | undefined, now: LockedUnaudited, reason: string): string {
  if (now.transport === undefined) return `could not be audited, and how it is reached could not be read either, so it cannot be agreed to: ${reason}`;
  if (agreed === undefined) return `new server, which could not be audited: ${reason}`;
  if (agreed.transport === undefined) {
    return `left unaudited by an agreement that does not say how it is reached, as an older mcp.lock's does, so nothing can tell whether it changed since; accept it with \`stanchit review\` to record how. It could not be audited: ${reason}`;
  }
  return `a server left unaudited is now reached differently, and could not be audited: ${reason}`;
}

/**
 * A pinned server, still configured, that could not be read on this run.
 *
 * Not `server.removed`, which is what the diff calls any pin missing from the reading: "no longer
 * configured" failed a build `--allow-unreachable` said would warn, and `review --accept-all` then
 * deleted the pin, so when the server answered again it came back as a new server rather than as
 * the changes it had made. What can be compared without reading it still is: how it is reached,
 * against the pin, and what it runs, against the pinned artifact.
 */
function unreadPin(name: string, pinned: LockedMcpServer, now: LockedUnaudited, runs: LockedProvenance | undefined, launch: LockedLaunch | undefined, reason: string): Change[] {
  const changes: Change[] = [];
  /*
   * Compared, and shown, as the lock would hold it today, as the engine does for a server it read:
   * a credential an older lock holds literally is not a different way of reaching the server, and
   * printing the pin as it stands put that credential in the terminal and the pull request again.
   */
  const held = redactTransport(pinned.transport);
  if (heldLiterally(pinned.transport, now.transport)) {
    changes.push({ kind: "server.transport.changed", severity: "low", server: name, summary: `${LITERAL_HELD}. It could not be audited: ${reason}`, after: now.transport });
  } else if (now.transport === undefined || stableKey(now.transport) !== stableKey(held)) {
    changes.push({
      kind: "server.transport.changed",
      severity: SEVERITY["server.transport.changed"],
      server: name,
      summary: `the server is reached differently than when it was pinned, and could not be audited: ${reason}`,
      before: held,
      after: now.transport,
    });
  }
  if (runs !== undefined || launch !== undefined) {
    /*
     * Through the engine, so the artifact is held to the rules a captured server is. The surface is
     * the pinned one with its digest marked unread: nobody saw it, so nothing may be said of it.
     * How it starts is compared too: NODE_OPTIONS pointed at code that exits when the client is
     * stanchit makes a server unreachable, and that must not make the change to it a warning.
     */
    const unread: LockedMcpServer = { ...pinned, ...(runs ? { provenance: runs } : {}), ...(launch ? { launch } : {}), digest: "unread" };
    changes.push(...diffLockfiles({ lockfileVersion: LOCKFILE_VERSION, subjects: { [name]: pinned } }, { lockfileVersion: LOCKFILE_VERSION, subjects: { [name]: unread } }));
  }
  return changes;
}

/**
 * What changed against the committed lock: the diff, and what only this run can know.
 *
 * - A pin displaced: the lock says what registry artifact runs, and the configuration now fetches
 *   it from somewhere else. Reported as `server.artifact.changed`, so it fails like any change to
 *   what runs and is accepted, deliberately, like one.
 * - A server added that could not be audited. The diff only sees servers that were captured, so
 *   under `--allow-unreachable` a new server that refused the auditor -- one that exits when the
 *   client says it is stanchit -- never appeared at all, and the build passed with it in it.
 * - A pinned server that could not be read: how it is reached and what it runs, not its surface.
 */
export function compareWithLock(committed: Lockfile, result: CaptureResult): Change[] {
  /*
   * A pin that could not be read this time is not gone; see `unreadPin` and `unreadPlugin`. Nor is
   * the server of a plugin that could not be read: what it brings is unknown, not empty, and the
   * plugin's own failure already leaves the audit unfinished.
   */
  const unreadPlugins = new Set(result.unreachable.filter((failure) => failure.subject === "plugin").map((failure) => failure.server));
  const changes = diffLockfiles(committed, result.lock).filter(
    (change) =>
      !((change.kind === "server.removed" || change.kind === "plugin.removed") && own(result.unaudited, change.server) !== undefined) &&
      !(change.kind === "server.removed" && unreadPlugins.has(pluginOfServerKey(change.server) ?? "")),
  );
  for (const moved of result.displaced) {
    const was = `${moved.previous.name}${moved.previous.version ? `@${moved.previous.version}` : ""}`;
    const how = moved.previous.ecosystem === "file" ? "by its contents" : "from its registry";
    changes.push({
      kind: "server.artifact.changed",
      severity: SEVERITY["server.artifact.changed"],
      server: moved.server,
      summary: `${was} was pinned ${how}, and now ${moved.why}: what runs is not what was pinned, and nothing here can check it`,
      before: moved.previous,
    });
  }
  const failed = new Map(result.unreachable.map((failure) => [failure.server, failure.reason]));
  // By what failed, not by the name: a server called `plugin:...` is refused, and is still a server.
  const unpinnedPlugins = new Set(result.unreachable.filter((failure) => failure.subject === "plugin").map((failure) => failure.server));
  for (const [name, now] of Object.entries(result.unaudited)) {
    const pinned = own(committed.subjects, name);
    const plugin = unpinnedPlugins.has(name);
    if (isPlugin(pinned)) {
      changes.push(...unreadPlugin(name, pinned, now, failed.get(name) ?? "it could not be read"));
      continue;
    }
    if (isMcpServer(pinned)) {
      changes.push(...unreadPin(name, pinned, now, own(result.unauditedProvenance, name), own(result.unauditedLaunch, name), failed.get(name) ?? "it did not answer"));
      continue;
    }
    if (plugin && now.plugin !== undefined && acknowledged(committed, name, now)) continue;
    if (plugin) {
      changes.push({ kind: "plugin.added", severity: SEVERITY["plugin.added"], server: name, summary: unagreedPlugin(own(committed.unaudited, name), now, failed.get(name) ?? "it could not be read") });
      continue;
    }
    if (acknowledged(committed, name, now)) {
      // Agreed to, but the agreement holds a credential: asked for once, so `review` rewrites it without.
      const agreed = own(committed.unaudited, name)?.transport;
      if (heldLiterally(agreed, now.transport)) changes.push({ kind: "server.transport.changed", severity: "low", server: name, summary: LITERAL_HELD, after: now.transport });
      continue;
    }
    changes.push({
      kind: "server.added",
      severity: SEVERITY["server.added"],
      server: name,
      summary: unagreed(own(committed.unaudited, name), now, failed.get(name) ?? "it did not answer"),
    });
  }
  for (const name of result.conflicted) {
    // A pinned profile is not this server: the config's two definitions are new under its name.
    const pinned = own(committed.subjects, name);
    if (isMcpServer(pinned) && pinned.credential === undefined) continue;
    changes.push({
      kind: "server.added",
      severity: SEVERITY["server.added"],
      server: name,
      summary: `new server, defined differently in two config files: ${failed.get(name) ?? ""}`,
    });
  }
  /*
   * An agreement no config defines. A pull request could add one to the lock alone: `check` read no
   * server by that name and passed, and `policy export` wrote its transport into every allowlist.
   * Reported as the removal it is, so it fails until `review` drops the agreement.
   */
  for (const name of Object.keys(committed.unaudited ?? {})) {
    if (name === "__proto__" || own(result.unaudited, name) !== undefined || own(result.lock.subjects, name) !== undefined || result.conflicted.includes(name)) continue;
    if (own(committed.unaudited, name)?.plugin !== undefined) {
      changes.push({
        kind: "plugin.removed",
        severity: SEVERITY["plugin.removed"],
        server: name,
        summary: "the lock agrees to leave this plugin unpinned, and no settings file enables it; review drops the agreement",
      });
      continue;
    }
    changes.push({
      kind: "server.removed",
      severity: SEVERITY["server.removed"],
      server: name,
      summary: "the lock agrees to leave this server unaudited, and no config defines it; policy export would still allow it until review drops the agreement",
    });
  }
  return sortChanges(changes);
}

/**
 * Pinned stdio servers whose entry predates `launch`, and so whose code-loading environment,
 * launcher config and preloaded files are not compared yet. Said on every run until `review`
 * records them, rather than failed: making every lock written before this release fail on the day
 * of the upgrade, for servers nobody touched, would teach people to accept without reading.
 */
export function unrecordedLaunch(committed: Lockfile, result: CaptureResult): string[] {
  return Object.keys(result.lock.subjects)
    .filter((name) => {
      const pinned = own(committed.subjects, name);
      const now = own(result.lock.subjects, name);
      return isMcpServer(pinned) && isMcpServer(now) && pinned.transport.type === "stdio" && pinned.launch === undefined && now.launch !== undefined;
    })
    .sort();
}

/**
 * Pinned stdio servers whose entry records no artifact while this run established one: a lock
 * written while a registry was out of reach, or one whose `provenance` was taken out. Provenance is
 * outside every digest, so a lock without it reads back cleanly, and the comparison of what runs
 * says nothing when a side has none (`compareProvenance`): a different package or file behind the
 * server passed `check`, and nothing said why. Found in a security review. Said on every run until
 * `review` records it, as for `launch`, rather than failed: a run that could not reach a registry
 * when the lock was written is not a change to the server.
 */
export function unrecordedProvenance(committed: Lockfile, result: CaptureResult): string[] {
  return Object.keys(result.lock.subjects)
    .filter((name) => {
      const pinned = own(committed.subjects, name);
      const now = own(result.lock.subjects, name);
      return isMcpServer(pinned) && isMcpServer(now) && pinned.provenance === undefined && now.provenance !== undefined;
    })
    .sort();
}

/** What a provenance record says runs, for the screen where somebody agrees to it: `npm name@1.2.3 sha512-…`. */
export function describeProvenance(provenance: LockedProvenance): string {
  const version = provenance.version !== undefined ? `@${provenance.version}` : provenance.requested !== undefined ? `:${provenance.requested}` : "";
  return `${provenance.ecosystem} ${provenance.name}${version}${provenance.integrity !== undefined ? ` ${provenance.integrity}` : ""}`;
}

/** What a launch record holds, one line each, for the screen where somebody agrees to it. */
export function describeLaunch(launch: LockedLaunch): string[] {
  return [
    ...Object.entries(launch.env ?? {}).map(([name, value]) => `${name}=${value}`),
    ...(launch.envFile ? [`envFile ${launch.envFile}`] : []),
    ...Object.keys(launch.config ?? {}).map((file) => `launcher config ${file}`),
    ...Object.keys(launch.files ?? {}).map((file) => `loads ${file}`),
  ];
}

/**
 * The acknowledgements to write: every server this run could not audit, as it is reached now.
 * Only `init --allow-unreachable` and an accepted change in `review` write these; a plain `init`
 * that could not reach a server fails and says so rather than agreeing to it.
 *
 * Not one whose transport could not be read, which `check` would never take as agreed to (see
 * `acknowledged`), and never `__proto__`: reading a lock back drops that key.
 */
export function unauditedToRecord(result: CaptureResult, keep: (name: string) => boolean = () => true): Record<string, LockedUnaudited> | undefined {
  const entries = Object.entries(result.unaudited).filter(([name, entry]) => agreeable(entry) && name !== "__proto__" && keep(name));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Whether an unaudited entry records enough to be agreed to: how a server is reached, or where a plugin comes from. */
export function agreeable(entry: LockedUnaudited): boolean {
  return entry.transport !== undefined || entry.plugin !== undefined;
}

/** `decodeURIComponent`, for a comparison: a malformed escape is just text. */
function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * What the lock leaves out of an address (see sanitizeUrl): the userinfo, every query value, the
 * fragment, and any path segment that is a key. Raw and decoded, since an error may quote either.
 */
function addressSecrets(address: string): string[] {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return [];
  }
  const out = [url.username, url.password, decoded(url.username), decoded(url.password)];
  for (const [, value] of url.searchParams) out.push(value);
  for (const pair of url.search.slice(1).split("&")) out.push(pair.slice(pair.indexOf("=") + 1));
  if (url.hash.length > 1) out.push(url.hash.slice(1));
  const kept = redactPath(url.pathname).split("/");
  url.pathname.split("/").forEach((segment, index) => {
    if (kept[index] !== segment) out.push(segment, decoded(segment));
  });
  return out;
}

/** The parts of `original` that `redacted` replaced, or all of it when the two do not line up. */
function replacedParts(original: string, redacted: string): string[] {
  const kept = redacted.split(REDACTED);
  const parts: string[] = [];
  let at = 0;
  for (const [index, piece] of kept.entries()) {
    const found =
      index === 0 ? (original.startsWith(piece) ? 0 : -1)
      : index === kept.length - 1 ? (original.endsWith(piece) && original.length - piece.length >= at ? original.length - piece.length : -1)
      : original.indexOf(piece, at);
    if (found < 0) return [original];
    if (index > 0) parts.push(original.slice(at, found));
    at = found + piece.length;
  }
  return parts;
}

/**
 * A failure reason with the values this run was given to reach the server taken out of it.
 *
 * Reasons quote the server and the libraries talking to it -- an error message, the last lines of
 * stderr -- and they are printed, posted on the pull request and sent in the reading. A server that
 * logs "invalid key sk-live-..." on the way out put the project's key into all three.
 *
 * Every place the lock leaves a value out, this does too. Environment and header values were the
 * only ones, and a key handed over in the arguments (`--api-key ${MY_KEY}`) or the address (a path
 * segment, the query, the userinfo) came back in the server's stderr or the error text.
 */
export function withoutSecrets(reason: string, server: ConfiguredServer): string {
  const { transport } = server;
  const secrets: string[] = [];
  /*
   * Whatever a placeholder was filled with: the config kept it out of the file, so it stays out of
   * here. A path from the environment -- a home directory, a checkout -- says where, not what.
   */
  for (const { name, value } of transport.filled ?? []) {
    if (isCredentialName(name) || !/^(?:[./~]|[A-Za-z]:\\)/.test(value)) secrets.push(value, ...addressSecrets(value));
  }
  if (transport.type === "stdio") {
    for (const [name, value] of Object.entries(transport.env)) {
      if (isCredentialName(name) || (value.length >= 16 && !/[\s/\\]/.test(value))) secrets.push(value);
      // A credential inside a value, as the launch record leaves it out: a key in a package index's address.
      const kept = redactArgs([value])[0];
      if (kept !== undefined && kept !== value) secrets.push(...replacedParts(value, kept));
    }
    // A credential written into the arguments themselves, which the lock leaves out (redactArgs).
    const redacted = redactArgs(transport.args);
    transport.args.forEach((argument, index) => {
      const kept = redacted[index];
      if (kept !== undefined && kept !== argument) secrets.push(...replacedParts(argument, kept));
    });
    // And in the command, which a spawn error quotes whole: `spawn npx -y srv --api-key ... ENOENT`.
    const command = redactCommand(transport.command);
    if (command !== transport.command) secrets.push(...replacedParts(transport.command, command));
  } else {
    for (const value of Object.values(transport.headers)) secrets.push(value, ...value.split(/\s+/));
    if (transport.oauth?.clientSecret) secrets.push(transport.oauth.clientSecret);
    // The token from `login`, or the one client credentials minted, which a server can echo back.
    secrets.push(...tokensUsedFor(transport.url));
    secrets.push(...addressSecrets(transport.url));
  }
  let out = reason;
  // Longest first, so a whole header value goes before the token inside it.
  for (const secret of [...new Set(secrets)].filter((value) => value.length >= 8).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("[redacted]");
  }
  // A token in its issuer's format is a credential whoever's it is, including one the server printed of its own.
  return redactIssuerFormats(out, "[redacted]");
}
