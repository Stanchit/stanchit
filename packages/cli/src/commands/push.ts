/**
 * `stanchit push` -- capture the current surface and send it to a control plane, which decides
 * the verdict.
 *
 * The exit code comes from the server, not from here. That is the point of pushing rather than
 * checking: policy lives where the repository being audited cannot edit it, so a pull request
 * cannot widen what its own build is allowed to do.
 */
import { accessHints } from "@stanchit/core/config/access";
import { createHash } from "node:crypto";
import { redactIssuerFormats, severityRank } from "@stanchit/core";
import { z } from "zod";
import { adviseOn, advisoriesOffByEnv, releasesToLookUp, type ServerRelease } from "../advisories";
import { captureAll, type CaptureResult, type PluginPins } from "../audit";
import { ADVISORY_ATTRIBUTION, advisoriesByServer, advisoryLine } from "../report/advisories";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { describeRefusal } from "../report/push-error";
import { floatingDependenciesNotes, floatingNotes } from "../report/floating";
import { redactedNotes } from "../report/redacted";
import { isPluginName, isPluginServerName } from "../report/subjects";
import { AUDIT_FAILURE_LABEL, type AdvisoryCheck, type Unreachable } from "../report/types";
import { acquireBuildToken, acquireReadingToken, BUILD_TOKEN_HEADER, READING_TOKEN_HEADER, readingAudience, readingAudienceBase } from "../lib/build-token";
import { VERSION } from "../lib/version";
import { readingOrigin } from "../lib/origin";
import { isPluginServerKey, lockClient, mcpServers, plugins as lockedPlugins, type LockedPlugin } from "../lock/types";
import { pluginSettingsSchema } from "../lock/schema";
import { boundReason } from "../mcp/types";
import type { CommonOptions } from "./options";
import { lockOwners } from "../lib/codeowners";

export interface PushOptions extends CommonOptions {
  apiUrl?: string;
  token?: string;
  project?: string;
  ref?: string;
  commit?: string;
  /**
   * Marks this as a scheduled reading rather than one a build asked for.
   *
   * A build tells you the surface was right when you shipped. It cannot tell you the surface is
   * still right at three in the morning, and a server that changes the day after a release is
   * unobserved until the next one: on a weekly cadence that is six days of an agent running
   * against something nobody approved. Running the collector on a schedule closes that, and the
   * context is what lets a reader tell the two apart afterwards.
   */
  watch?: boolean;
}

interface IngestResponseBody {
  readingId: string;
  verdict: "clean" | "drift" | "blocked";
  exitCode: 0 | 1 | 2;
  changes: Array<{ kind: string; severity: string; server: string; member?: string; summary: string }>;
  decision: { blocked: boolean; reasons: Array<{ code: string; message: string }> };
  url: string;
  /** Absent from a control plane older than signed readings, which is read as nothing to say. */
  identity?: {
    trust: "trusted" | "verified" | "unverified";
    repository?: string;
    ref?: string;
    rejected?: string;
    /** The provider signed this reading's contents too. Absent from a control plane before 0.7.0's. */
    boundToReading?: boolean;
    /** Why the token for this reading's contents was refused while the build's was accepted. */
    bindingRefused?: string;
  };
  /**
   * How many of the reading's plugins were recorded. Absent from a control plane before 0.8.0,
   * which drops `plugins` and `unreachablePlugins` unread.
   */
  plugins?: { recorded: number };
  /**
   * How many of the servers the reading's plugins bring were recorded. Absent from a control plane
   * before 0.10.0, which drops the three lists unread.
   */
  pluginServers?: { recorded: number };
  /**
   * The servers in this reading that were not audited and that the control plane's policy accepts,
   * one at a time: in this project, reached as it was when somebody accepted it, and not audited for
   * the same reason. Named as this reading named them. Absent from a control plane that does not
   * accept them one at a time, which is read as none.
   */
  accepted?: Array<{ server: string; cause?: string; until?: string; grantedBy?: string }>;
}

/*
 * What a control plane answers when asked which pin of each plugin to start its servers against
 * (`POST /api/v1/ingest/plugin-pins`). Read as strictly as the lock reads a plugin's files and its
 * settings: this decides what runs here, so an answer that does not hold together starts nothing.
 */
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const pinsAnswer = z.object({
  plugins: z.record(
    z.string(),
    z.object({
      files: z.record(z.string(), z.string().regex(SHA256)).nullable(),
      held: z.enum(["unknown", "pending", "denied"]).optional(),
      userConfig: z.unknown().optional(),
    }),
  ),
});

/*
 * Whether the organization looks up known advisories, from the control plane (`GET
 * /api/v1/ingest/settings`, control plane 0.15.0 and later). `push` reads no lock, so the lock's
 * `policy.advisories.lookup` cannot reach it: for a project that pushes, that choice is the
 * organization's, in its policy (DESIGN-PINNED-ADVISORIES.md, "push and the app"). Nothing is
 * looked up until the control plane says yes, so a control plane that would drop the advisories
 * unread is never the reason a package name reaches osv.dev.
 */
const settingsAnswer = z.object({ advisories: z.object({ lookup: z.boolean() }) });

/** Whether to look advisories up on this push, and if not, what the reading says about it. */
type AdvisoryPlan =
  | { lookUp: true }
  /** Not looked up, and sent that way, with why. */
  | { lookUp: false; status: "off" | "not-checked"; reason: string }
  /** Not looked up, and nothing sent: the control plane does not record advisories. */
  | { lookUp: false; status?: undefined };

/** The control plane's answer, or why there is none. Never throws, and never quotes the request. */
async function askAdvisoryPlan(apiUrl: string, token: string, timeoutMs: number): Promise<AdvisoryPlan> {
  const unknown = (why: string): AdvisoryPlan => ({ lookUp: false, status: "not-checked", reason: `the control plane did not say whether this organization looks them up: ${why}` });
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/v1/ingest/settings`, {
      headers: { authorization: `Bearer ${token}` },
      // A redirect would carry the token wherever it points, as for the reading.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // The error's code, not its message: nothing of the request, the token included, goes to the log.
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    return unknown(typeof code === "string" ? `it could not be reached (${code})` : (error as Error).name === "TimeoutError" ? "it did not answer in time" : "it could not be reached");
  }
  // A control plane from before advisories: it would drop them unread, so none are looked up for it.
  if (response.status === 404) return { lookUp: false };
  if (!response.ok) return unknown(`it answered ${response.status}`);
  const parsed = settingsAnswer.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) return unknown("its answer did not hold a setting for them");
  return parsed.data.advisories.lookup ? { lookUp: true } : { lookUp: false, status: "off", reason: "turned off by the organization's policy on the control plane" };
}

/*
 * The control plane's limits on the advisories a reading carries, from its ingest schema. Past them
 * the control plane drops the advisories and keeps the reading, so they are kept to here.
 */
const MAX_ADVISORIES = 2_000;
const MAX_ADVISORY_SERVERS = 1_000;
/** A plugin's server is named with up to 500 characters (`MAX_PLUGIN_SERVER_KEY`). */
const MAX_ADVISORY_SERVER = 500;

/**
 * The lookup as a reading carries it: for each server, the release looked up, or why none was; and
 * what was found. No links: the control plane builds each from the id, which it checks, so no link
 * in a page is one a reading wrote. Nothing the lock's policy decides (`failOn`, `ignore`): `push`
 * reads no lock, and the verdict is the control plane's.
 */
function sentAdvisories(check: AdvisoryCheck, releases: ServerRelease[]): { body: Record<string, unknown>; cut: number } {
  const named = (entry: { server: string }) => entry.server.length > 0 && entry.server.length <= MAX_ADVISORY_SERVER;
  // Worst first when there are more than fit, so what is cut is the least of them.
  const found = check.found.filter(named);
  const kept = found.length <= MAX_ADVISORIES ? found : [...found].sort((a, b) => severityRank(a.severity) - severityRank(b.severity)).slice(0, MAX_ADVISORIES);
  return {
    cut: found.length - kept.length,
    body: {
      status: check.status,
      ...(check.reason !== undefined ? { reason: sentReason(check.reason) } : {}),
      source: check.source,
      releases: releases
        .filter(named)
        .slice(0, MAX_ADVISORY_SERVERS)
        .map(({ server, ecosystem, name, version }) => ({ server, ecosystem, name, version })),
      found: kept.map(({ server, id, aliases, severity, summary, fixed }) => ({
        server,
        id,
        aliases,
        severity,
        ...(summary !== undefined ? { summary } : {}),
        ...(fixed !== undefined ? { fixed } : {}),
      })),
      notLookedUp: check.notLookedUp.filter(named).slice(0, MAX_ADVISORY_SERVERS),
    },
  };
}

/** The advisories found, said here as `check` lists them. They are OSV's text, so escaped. */
function advisoryNotes(check: AdvisoryCheck | undefined): string[] {
  if (check?.status === "not-checked") return [`${yellow("advisories not checked:")} ${visibleControls(check.reason ?? "the lookup did not finish")}`];
  if (check?.status !== "checked" || check.found.length === 0) return [];
  const lines: string[] = [];
  for (const group of advisoriesByServer(check.found)) {
    const count = group.advisories.length;
    lines.push(`${yellow("note:")} ${visibleControls(group.server)} runs ${visibleControls(group.release)}, which has ${count} known ${count === 1 ? "advisory" : "advisories"}:`);
    for (const advisory of group.advisories) lines.push(`  ${visibleControls(advisoryLine(advisory))}`);
  }
  lines.push(dim(`  The control plane shows them where the server is approved; they do not change its verdict. ${ADVISORY_ATTRIBUTION}`));
  return lines;
}

/** Why a plugin has no pin to start against, in the words the reading and the job log carry. */
const HELD: Record<"unknown" | "pending" | "denied", string> = {
  unknown: "it has not seen the plugin",
  pending: "nobody has approved the plugin or accepted a change to it",
  denied: "the plugin is denied",
};

/*
 * A control plane's limits on a reading's plugins, checked here so that a project past them is
 * told so by name rather than answered with a 400 for the whole reading.
 */
const MAX_PLUGINS = 500;
const MAX_PLUGIN_KEY = 300;
/** `<plugin key> › <server>`, and a file of definitions named the same way: up to 300, 3 and 128, with a client after. */
const MAX_PLUGIN_SERVER_KEY = 500;
const MAX_PLUGIN_REASON = 2_000;

/** Said for a control plane that answers as one from before plugins. */
const PLUGINS_NOT_RECORDED = "this control plane does not record plugins yet";
const PLUGINS_NEED = "That needs control plane 0.8.0 or later.";
const PLUGIN_SERVERS_NEED = "That needs control plane 0.10.0 or later.";

/**
 * Which pin of each plugin a person stood behind, from the control plane, as `captureAll` takes it.
 * Sent the plugin entries the reading will carry; nothing is recorded by asking. A plugin the answer
 * leaves out, or whose files do not read as a pin, starts none of its servers.
 */
async function askForPins(
  apiUrl: string,
  token: string,
  project: string,
  plugins: Readonly<Record<string, LockedPlugin>>,
  timeoutMs: number,
  notes: string[],
): Promise<PluginPins> {
  const response = await fetch(`${apiUrl}/api/v1/ingest/plugin-pins`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      project,
      plugins: Object.entries(plugins).map(([name, entry]) => ({ name, client: lockClient(entry.source.client), sourceFile: entry.source.file, digest: entry.digest, surface: entry })),
    }),
    // A redirect would carry the token wherever it points, as for the reading.
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(
      response.status === 404 ? `it answered 404, as a control plane before plugins' servers does. ${PLUGIN_SERVERS_NEED}` : describeRefusal(response.status, await response.text()).text,
    );
  }
  const parsed = pinsAnswer.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new Error("its answer did not say which pin of each plugin to start against");

  const pins: PluginPins = { previous: { lockfileVersion: 3, subjects: {} }, pluginUserConfig: {}, held: {} };
  for (const [name, entry] of Object.entries(plugins)) {
    const pin = Object.hasOwn(parsed.data.plugins, name) ? parsed.data.plugins[name] : undefined;
    if (pin === undefined) {
      pins.held[name] = "it did not answer for this plugin";
      continue;
    }
    if (pin.userConfig !== undefined) {
      const settings = pluginSettingsSchema.safeParse(pin.userConfig);
      if (settings.success) Object.defineProperty(pins.pluginUserConfig, name, { value: settings.data, enumerable: true });
      else notes.push(`the control plane's settings for ${name} are not names of environment variables, so they were not used`);
    }
    if (pin.files === null) {
      pins.held[name] = pin.held ? HELD[pin.held] : "it has no pin of it";
      continue;
    }
    // The plugin as pinned now, with the files of the pin a person stood behind: what each definition is compared with.
    Object.defineProperty(pins.previous.subjects, name, { value: { ...entry, files: pin.files }, enumerable: true });
  }
  return pins;
}

/**
 * Why a plugin could not be pinned, as the reading carries it. The reason can quote an address from
 * a settings file or a line of git's stderr, so it goes as the lock records an address: no userinfo,
 * query or fragment, and no token in an issuer's format. Bounded to what the control plane accepts.
 */
function sentPluginReason(reason: string): string {
  const addresses = reason.replace(/\/\/[^/@\s"']+@/g, "//").replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"']*)[?#][^\s"']*/gi, "$1");
  const cleaned = redactIssuerFormats(addresses, "[redacted]");
  // Cut short of the limit when cut at all: `boundReason` says how much it left out, after the cut.
  return cleaned.length <= MAX_PLUGIN_REASON ? cleaned : boundReason(cleaned, MAX_PLUGIN_REASON - 50);
}

/** One line about which build the control plane believes sent this, or nothing worth a line. */
function describeIdentity(identity: IngestResponseBody["identity"], hint: string | undefined): string | undefined {
  // The control plane's words, escaped like any text this tool did not write itself.
  const shown = (text: string) => visibleControls(text);
  const where = shown(`${identity?.repository ?? ""}${identity?.ref ? ` @ ${identity.ref}` : ""}`);
  // Whether the signature covers what was sent, or only who sent it. Said only when the control plane said.
  const contents = identity?.boundToReading
    ? " · contents signed"
    : identity?.bindingRefused
      ? ` · contents not signed: ${shown(identity.bindingRefused)}`
      : "";
  if (identity?.trust === "trusted") return `${green("signed")} ${dim(`${where} · a trusted build${contents}`)}`;
  if (identity?.trust === "verified") {
    return `${yellow("signed")} ${dim(`${where} · not a build this organization lists as trusted${contents}`)}`;
  }
  if (identity?.rejected) return `${red("build token refused")} ${dim(shown(identity.rejected))}`;
  return hint ? dim(`unsigned: ${hint}`) : undefined;
}

/** Why an API address cannot be trusted with a token, or nothing if it can. Never echoes the address. */
export function refuseApiUrl(apiUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return "the control plane's address is not a URL.";
  }
  if (url.username || url.password) return "the control plane's address carries credentials. Pass the token with --token or STANCHIT_TOKEN instead.";
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return undefined;
  return `the control plane has to be reached over https (http only on this machine), not ${url.protocol}`;
}

/** What an HTTP header value cannot hold. */
export const UNSENDABLE = /[\r\n\0]/;

/** A label cut to `max` characters, ending in "…" when cut. For what names a thing to a reader, never for a key. */
function cutLabel(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - 1);
  // Never half of a character written as two UTF-16 units.
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

/*
 * The control plane's limits on the strings a reading carries, from its ingest schema. One past
 * them got the whole reading refused with a 400, every server in it unrecorded. What only labels a
 * thing (a failure's name, a file, a reason) is cut to fit; what the control plane knows a thing by
 * (a server's name, the project) is refused here, by name. What is printed here is never cut.
 */
const MAX_NAME = 200;
const MAX_SOURCE_FILE = 500;
const MAX_REASON = 2_000;
/** How much of a not-audited server's transport a control plane keeps, as JSON. One past it is left out rather than refusing the reading. */
const MAX_FAILURE_TRANSPORT = 8_000;

/**
 * Why a server was not audited, as a control plane matches an acceptance by it: refused this client,
 * refused these credentials, did not answer, or held for a person's approval, which no acceptance covers.
 */
function causeOf(failure: Unreachable): "auth" | "forbidden" | "unreachable" | "not-started" {
  return failure.notStarted === true ? "not-started" : failure.kind;
}

/**
 * How a server that was not audited is reached, exactly as `mcp.lock` would agree to it: the
 * transport with every credential already taken out (`lockTransport`), which is what `servers`
 * carries in each surface. A control plane matches an acceptance by it, so a server reached some
 * other way is asked about again. Nothing for one whose transport could not be read, or one too
 * long to send, which no acceptance can then cover.
 */
function sentTransport(result: CaptureResult, name: string): Record<string, unknown> | undefined {
  const transport = Object.hasOwn(result.unaudited, name) ? result.unaudited[name]?.transport : undefined;
  if (transport === undefined || JSON.stringify(transport).length > MAX_FAILURE_TRANSPORT) return undefined;
  return transport as unknown as Record<string, unknown>;
}

/** A failure's reason within the control plane's limit. `boundReason` says how much it left out after its cut, so it cuts short of the limit. */
function sentReason(reason: string): string {
  return reason.length <= MAX_REASON ? reason : boundReason(reason, MAX_REASON - 50);
}

export async function runPush(options: PushOptions): Promise<ExitCode> {
  const apiUrl = (options.apiUrl ?? process.env["STANCHIT_API_URL"] ?? "").replace(/\/+$/, "");
  const token = options.token ?? process.env["STANCHIT_TOKEN"] ?? "";
  if (!apiUrl || !token) {
    /*
     * Name the one that is missing. Both were reported as "needs a control plane to push to",
     * so supplying the URL and forgetting the token produced a message about the URL, which is
     * the part that was already correct.
     */
    const missing = !apiUrl && !token ? "a control plane to push to, and a token" : !apiUrl ? "a control plane to push to" : "a collector token";
    process.stderr.write(
      [
        red(`push needs ${missing}.`),
        ...(!apiUrl ? [dim("  --api <url> or STANCHIT_API_URL")] : []),
        ...(!token ? [dim("  --token <token> or STANCHIT_TOKEN")] : []),
        "",
      ].join("\n"),
    );
    return EXIT_INCOMPLETE;
  }

  /*
   * Where the token goes. Plain http sent the collector token and the CI's identity token in
   * clear; credentials in the URL were echoed back in an error; and a redirect to another host
   * carried the reading and the identity token with it (fetch drops `authorization` on a
   * cross-origin redirect but keeps every other header). So: https, or http to this machine for
   * a local control plane, no userinfo, and never a redirect.
   */
  const refusal = refuseApiUrl(apiUrl);
  if (refusal) {
    process.stderr.write(`${red("push refused:")} ${refusal}\n`);
    return EXIT_INCOMPLETE;
  }

  /*
   * A token with a line break in it cannot be sent as a header, and Node's refusal quotes the
   * whole header -- `Headers.append: "Bearer <token>" is an invalid header value` -- which was
   * printed to the job log as the reason. Refused here, by name.
   */
  if (UNSENDABLE.test(token)) {
    process.stderr.write(
      `${red("push refused:")} the collector token (${options.token !== undefined ? "--token" : "STANCHIT_TOKEN"}) contains a line break or NUL; a secret saved with a trailing newline is the usual cause\n`,
    );
    return EXIT_INCOMPLETE;
  }
  /*
   * On the command line, a token is in every process listing on the machine for as long as this
   * runs, and in shell history after. Not refused, since scripts depend on it; said.
   */
  if (options.token !== undefined) {
    process.stderr.write(`${yellow("note:")} --token is visible to other processes on this machine; prefer STANCHIT_TOKEN.\n`);
  }

  /*
   * The project the pins are asked for: the reading's own, worked out as the reading works it out.
   * Its bounds are checked below, before anything is sent; a name the control plane refuses here
   * only means no plugin's server starts.
   */
  const asked = readingOrigin(options.projectRoot, { project: options.project, ref: options.ref, commit: options.commit });
  /*
   * Whether to look up known advisories: never when this run turns it off, and otherwise only when
   * the control plane says the organization does. Asked while the servers are read, which takes
   * longer; the answer is waited for only once they have been.
   */
  const offHere = options.advisories === false ? "turned off by --no-advisories" : advisoriesOffByEnv() ? "turned off by STANCHIT_ADVISORIES" : undefined;
  const advisoryPlan: Promise<AdvisoryPlan> =
    offHere !== undefined ? Promise.resolve({ lookUp: false, status: "off", reason: offHere }) : askAdvisoryPlan(apiUrl, token, options.timeoutMs);
  const pinNotes: string[] = [];
  const result = await captureAll({
    projectRoot: options.projectRoot,
    configFiles: options.configFiles,
    timeoutMs: options.timeoutMs,
    provenance: options.provenance,
    userConfigs: options.userConfigs,
    ...(options.container !== undefined ? { container: options.container } : {}),
    /*
     * Fetched as `check` fetches them, and sent in lists of their own beside the servers', never in
     * `servers` or `unreachable`. Control planes up to 0.7.0 drop the two new lists unread, where a
     * plugin in `servers` would refuse the whole reading and one in `unreachable` would be recorded
     * as a server that could not be reached. See DESIGN-PLUGIN-PINS.md, phase 3.
     */
    plugins: true,
    /*
     * The servers a plugin brings (DESIGN-PLUGIN-SERVERS-APP.md, decision 8). `push` reads no lock,
     * so it asks the control plane which pin of each plugin a person stood behind, and starts a
     * server only when the files its definition is read from hash as that pin's: a plugin update
     * cannot run a new command in CI, with CI's environment, before a person has approved it. A
     * plugin nobody approved, one that changed since, and one the control plane cannot answer for
     * start nothing, and their servers are sent as not audited.
     */
    pluginServers: "control-plane",
    pluginPins: (plugins) => askForPins(apiUrl, token, asked.project, plugins, options.timeoutMs, pinNotes),
  });
  for (const note of pinNotes) process.stderr.write(`${yellow("note:")} ${visibleControls(note)}\n`);
  // What is sent is the locked transport, so a credential left out of the lock is left out of the reading too.
  for (const note of redactedNotes(result.lock)) process.stderr.write(`${yellow("note:")} ${note}\n`);
  // Said whatever the control plane decides: the verdict is its call, and this is advice about the config, not a finding.
  for (const note of floatingNotes(result.floating)) process.stderr.write(`${yellow("note:")} ${note}\n`);
  for (const note of floatingDependenciesNotes(result.floatingDependencies)) process.stderr.write(`${yellow("note:")} ${note}\n`);
  // A plugin named with a source its client does not install: nothing pinned, nothing sent, and said, as `check` says it.
  for (const note of result.pluginNotes) process.stderr.write(`${yellow("note:")} ${visibleControls(note)}\n`);

  /*
   * Known advisories for the npm and PyPI releases this run read from their public registries, by
   * the rule `check` looks them up by (`advisories/index.ts`). Information, as the floating notes
   * are: a lookup that fails is said and sent as not checked, and never changes the exit code.
   */
  const plan = await advisoryPlan;
  let advisories: AdvisoryCheck | undefined;
  let lookedUp: ServerRelease[] = [];
  if (plan.lookUp) {
    advisories = await adviseOn(result, { timeoutMs: options.timeoutMs, ...(options.advisoryFetch ? { fetch: options.advisoryFetch } : {}) });
    if (advisories.status === "checked") lookedUp = releasesToLookUp(result).releases;
  } else if (plan.status !== undefined) {
    advisories = { status: plan.status, reason: plan.reason, source: "osv.dev", lookedUp: 0, found: [], notLookedUp: [] };
  }
  const sentAdvisoryCheck = advisories === undefined ? undefined : sentAdvisories(advisories, lookedUp);
  for (const line of advisoryNotes(advisories)) process.stderr.write(`${line}\n`);
  if (sentAdvisoryCheck !== undefined && sentAdvisoryCheck.cut > 0) {
    process.stderr.write(`${yellow("note:")} ${sentAdvisoryCheck.cut} of the advisories found were left out of the reading: a control plane accepts at most ${MAX_ADVISORIES}, and the worst were kept.\n`);
  }

  /*
   * Nothing to send, caught here rather than by the control plane.
   *
   * An empty reading is refused on arrival ("a reading has to contain at least one server or one
   * failure"), which is correct but useless to read: it describes the request body to somebody
   * who was only trying to audit a project, and never mentions that no client config was found
   * or where the collector looked. `init` has said both for as long as it has existed.
   *
   * Incomplete rather than clean, which is where this parts company with `init`. Init is a
   * person setting things up and being told they are in the wrong directory; push is a CI gate,
   * and a gate that passes because it found nothing to check is how a project quietly stops
   * being audited at all.
   *
   * A plugin counts, pinned or not: a reading of plugins alone is a reading.
   */
  // Configured servers only: a plugin's server goes in a list of its own, never in `servers`, where it would be taken for one the project configured.
  const pinnedServers = mcpServers(result.lock).filter(([, entry]) => entry.source.plugin === undefined);
  const serverFailures = result.unreachable.filter((failure) => failure.subject !== "plugin" && !isPluginServerKey(failure.server));
  const pinnedPluginServers = mcpServers(result.lock).filter(([, entry]) => entry.source.plugin !== undefined);
  // Every plugin's server read and not audited, and every file of definitions that could not be read, by `<plugin key> › …`.
  const pluginServerFailures = result.unreachable.filter((failure) => failure.subject !== "plugin" && isPluginServerKey(failure.server));
  const pinnedPlugins = lockedPlugins(result.lock);
  // A plugin that could not be pinned, by its key, or a settings file read for plugins that could not be read, by its path.
  const pluginFailures = result.unreachable.filter((failure) => failure.subject === "plugin");
  // A plugin's server never comes without its plugin, so the plugins' lists are enough to say there is something to send.
  if (pinnedServers.length === 0 && serverFailures.length === 0 && pinnedPlugins.length === 0 && pluginFailures.length === 0) {
    const read = [...new Set([...result.discovery.filesRead, ...(result.plugins?.filesRead ?? [])])];
    const looked = read.length > 0 ? read.join(", ") : "no client config files exist for this project";
    process.stderr.write(`No MCP servers or plugins found, so there is nothing to push.\n${dim(`Looked in: ${looked}`)}\n`);
    return EXIT_INCOMPLETE;
  }

  // What each config says its server reaches, for the control plane's access map: beside the lock entry, which has no place for it.
  const access = new Map(result.discovery.servers.map((server) => [server.name, accessHints(server.transport, { targets: options.targets === true })]));
  const servers = pinnedServers.map(([name, entry]) => ({
    name,
    // A control plane from before the field drops it unread.
    ...(access.get(name) === undefined ? {} : { access: access.get(name) }),
    transport: entry.transport.type,
    protocolEra: entry.protocol.era,
    protocolVersion: entry.protocol.version,
    // By its own name, which control planes from 0.7.0 accept. One a later version wrote, which this one does not know, is read as `generic`.
    client: lockClient(entry.source.client),
    // An absolute path, for a file named with --config outside the project and the home directory.
    sourceFile: cutLabel(entry.source.file, MAX_SOURCE_FILE),
    serverInfo: entry.serverInfo,
    digest: entry.digest,
    toolCount: entry.tools?.length ?? 0,
    resourceCount: entry.resources?.length ?? 0,
    promptCount: entry.prompts?.length ?? 0,
    surface: entry,
  }));
  // Each plugin's lock entry as `mcp.lock` holds it; the control plane works out its identity from that, not from the key.
  const plugins = pinnedPlugins.map(([name, entry]) => ({
    name,
    client: lockClient(entry.source.client),
    sourceFile: entry.source.file,
    digest: entry.digest,
    surface: entry,
  }));
  /*
   * Named by its key, which can be 300 characters already, by `<key> › <manifest>` for a Devin entry
   * a manifest names, or by a settings file's path. A label here, not a key, so one past the control
   * plane's limit is cut to fit rather than costing the whole reading a 400. A settings file says so
   * (`file`), as a config file does in `unreachable`.
   */
  const unreachablePlugins = pluginFailures.map((failure) => ({
    plugin: cutLabel(failure.server, MAX_PLUGIN_KEY),
    reason: sentPluginReason(failure.reason),
    ...(failure.file ? { file: true } : {}),
  }));
  /*
   * The servers plugins bring, in three lists of their own: the audited ones shaped as servers, by
   * their lock key with `source.plugin` in the surface; the ones not audited, with why, never the
   * server's stderr; and the ones that run a file in the plugin, which are never started.
   */
  const pluginServers = pinnedPluginServers.map(([name, entry]) => ({
    name,
    transport: entry.transport.type,
    protocolEra: entry.protocol.era,
    protocolVersion: entry.protocol.version,
    client: lockClient(entry.source.client),
    sourceFile: cutLabel(entry.source.file, MAX_PLUGIN_SERVER_KEY),
    serverInfo: entry.serverInfo,
    digest: entry.digest,
    toolCount: entry.tools?.length ?? 0,
    resourceCount: entry.resources?.length ?? 0,
    promptCount: entry.prompts?.length ?? 0,
    surface: entry,
  }));
  const unreachablePluginServers = pluginServerFailures.map((failure) => {
    const transport = sentTransport(result, failure.server);
    return {
      server: cutLabel(failure.server, MAX_PLUGIN_SERVER_KEY),
      reason: sentPluginReason(failure.reason.split("\n  server stderr:")[0] ?? failure.reason),
      cause: causeOf(failure),
      ...(transport ? { transport } : {}),
      ...(failure.file ? { file: true } : {}),
    };
  });
  const pluginCodeServers = result.pluginCodeServers.map((entry) => ({ server: cutLabel(entry.server, MAX_PLUGIN_SERVER_KEY), reason: sentPluginReason(entry.reason) }));
  // What a control plane that drops the lists unread has failed to record: anything audited or not. The code-only ones are information.
  const pluginServersSent = pluginServers.length > 0 || unreachablePluginServers.length > 0;
  /*
   * Both lists are always sent, empty when the project has no plugin. To the control plane, a
   * reading without them is from a collector that does not read plugins, and leaves every plugin's
   * presence as it was; so a project that removed its last plugin would never see it marked removed.
   * Control planes up to 0.7.0 drop both lists unread, empty or not.
   */
  // Whether anything is in them: what a control plane that drops them unread has failed to record.
  const pluginsSent = plugins.length > 0 || unreachablePlugins.length > 0;

  const tooMany =
    plugins.length > MAX_PLUGINS
      ? `enables ${plugins.length} plugins`
      : unreachablePlugins.length > MAX_PLUGINS
        ? `has ${unreachablePlugins.length} plugins that could not be pinned`
        : pluginServers.length > MAX_PLUGINS
          ? `has ${pluginServers.length} servers its plugins bring`
          : unreachablePluginServers.length > MAX_PLUGINS
            ? `has ${unreachablePluginServers.length} servers its plugins bring that were not audited`
            : pluginCodeServers.length > MAX_PLUGINS
              ? `has ${pluginCodeServers.length} servers that run code from its plugins`
              : undefined;
  if (tooMany) {
    process.stderr.write(`${red("push refused:")} this project ${tooMany}, and a control plane accepts at most ${MAX_PLUGINS} in one reading. Nothing was sent.\n`);
    return EXIT_INCOMPLETE;
  }
  const longServer = pluginServers.find((server) => server.name.length > MAX_PLUGIN_SERVER_KEY);
  if (longServer) {
    process.stderr.write(
      `${red("push refused:")} the plugin's server ${visibleControls(longServer.name.slice(0, 80))}… is named with ${longServer.name.length} characters, and a control plane accepts at most ${MAX_PLUGIN_SERVER_KEY}. Nothing was sent.\n`,
    );
    return EXIT_INCOMPLETE;
  }
  const longKey = plugins.find((plugin) => plugin.name.length > MAX_PLUGIN_KEY);
  if (longKey) {
    process.stderr.write(
      `${red("push refused:")} the plugin key ${visibleControls(longKey.name.slice(0, 80))}… is ${longKey.name.length} characters, and a control plane accepts at most ${MAX_PLUGIN_KEY}. Nothing was sent.\n`,
    );
    return EXIT_INCOMPLETE;
  }

  // A config's key, which nothing else bounds: a client takes any string, the empty one included.
  const misnamed = servers.find((server) => server.name.length === 0 || server.name.length > MAX_NAME);
  if (misnamed) {
    const what = misnamed.name.length === 0 ? "A server has an empty name" : `The server name ${visibleControls(misnamed.name.slice(0, 80))}… is ${misnamed.name.length} characters`;
    process.stderr.write(
      `${red("push refused:")} ${what}, and a control plane accepts 1 to ${MAX_NAME}. Rename it in ${visibleControls(misnamed.surface.source.file)}. Nothing was sent.\n`,
    );
    return EXIT_INCOMPLETE;
  }

  // The control plane's own limits, checked here so a bad flag is named rather than answered with a 400.
  for (const [flag, value, max] of [
    ["--project", options.project, 200],
    ["--ref", options.ref, 200],
    ["--commit", options.commit, 100],
  ] as const) {
    const control = value !== undefined && [...value].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f);
    if (value !== undefined && (value.trim() === "" || value.length > max || control)) {
      process.stderr.write(`${red(`${flag} has to be 1 to ${max} characters, with no control characters.`)}\n`);
      return EXIT_INCOMPLETE;
    }
  }
  const origin = readingOrigin(options.projectRoot, { project: options.project, ref: options.ref, commit: options.commit });
  const codeowners = lockOwners(options.projectRoot, options.lockPath);
  // A flag, CI's name and the remote's are bounded already; a folder's name is up to the filesystem.
  if (origin.projectFrom === "folder" && origin.project.length > MAX_NAME) {
    process.stderr.write(
      `${red("push refused:")} this folder's name, the project when nothing else names it, is ${origin.project.length} characters, and a control plane accepts at most ${MAX_NAME}. Pass --project. Nothing was sent.\n`,
    );
    return EXIT_INCOMPLETE;
  }
  /*
   * Said before sending, because this is the case that made two projects of one repository: a
   * laptop with no git remote named it after the folder, and CI named it after the repository.
   */
  if (origin.projectFrom === "folder") {
    process.stderr.write(
      `${yellow("note:")} reporting as project "${visibleControls(origin.project)}", this folder's name: no --project, CI variable or git remote names it. Pass --project so every push names it the same way.\n`,
    );
  }
  const body = {
    project: origin.project,
    ref: origin.ref,
    commit: origin.commit,
    context: options.watch
      ? "watch"
      : process.env["CI"] !== undefined && process.env["CI"] !== "false"
        ? "ci"
        : "local",
    collectorVersion: VERSION,
    servers,
    // The error, not the server's stderr: stderr is where a server prints its tokens and paths, and
    // this leaves the machine. The full reason is still printed locally. A failure is named by a
    // server, or by a config file's path, which is absolute for one named with --config elsewhere.
    unreachable: serverFailures.map((failure) => {
      // Why, and how it is reached as the lock would hold it, so the control plane can match one it accepts.
      const transport = sentTransport(result, failure.server);
      return {
        server: cutLabel(failure.server, MAX_NAME),
        reason: sentReason(failure.reason.split("\n  server stderr:")[0] ?? failure.reason),
        cause: causeOf(failure),
        ...(transport ? { transport } : {}),
        /*
         * A config file that could not be read, named by its path: without this a control plane
         * cannot tell it from a server whose transport could not be read or sent, and under its own
         * `allowUnreachable` it failed one that `check --allow-unreachable` lets warn. An older
         * control plane drops the field unread and treats the file as it always has.
         */
        ...(failure.file ? { file: true } : {}),
      };
    }),
    plugins,
    unreachablePlugins,
    // Always sent, empty when there are none, so the control plane can tell a plugin's last server gone.
    pluginServers,
    unreachablePluginServers,
    pluginCodeServers,
    /*
     * To a control plane that said whether to look them up, and whenever this run turned the lookup
     * off, which one that predates advisories drops unread. Otherwise such a control plane is asked
     * nothing about them and sent nothing.
     */
    ...(sentAdvisoryCheck !== undefined ? { advisories: sentAdvisoryCheck.body } : {}),
    /*
     * Who the repository's CODEOWNERS says owns the lock, so the control plane can send this
     * project's changes to that team. Only when the repository has the file. A control plane applies
     * it only from a build its trusted builds admit, never a pull request's, which could have edited
     * the file; one that predates it drops it unread.
     */
    ...(codeowners !== undefined ? { codeowners } : {}),
  };

  /*
   * The collector token says which organization this is; the build token says which build. Asked
   * for after the capture rather than before, because GitHub's tokens live for minutes and a slow
   * server could otherwise outlast one.
   */
  /*
   * The body is serialised once, and those exact bytes are both hashed and sent: the control
   * plane hashes what arrives before it parses anything, so a second serialisation that happened
   * to order or space things differently would be a different reading.
   */
  const payload = JSON.stringify(body);
  const digest = createHash("sha256").update(payload).digest("hex");
  const [build, reading] = await Promise.all([
    acquireBuildToken({ apiUrl }),
    acquireReadingToken(readingAudience(readingAudienceBase(apiUrl), digest)),
  ]);
  const sendable = (candidate: string | undefined, what: string): string | undefined => {
    if (candidate === undefined || !UNSENDABLE.test(candidate)) return candidate;
    process.stderr.write(`${yellow("note:")} ${what} contains a line break or NUL, so it was left out; the reading goes unsigned.\n`);
    return undefined;
  };
  const buildToken = sendable(build && "token" in build ? build.token : undefined, "the identity token (STANCHIT_ID_TOKEN)");
  const readingToken = sendable(reading && "token" in reading ? reading.token : undefined, "the reading token");

  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...(buildToken ? { [BUILD_TOKEN_HEADER]: buildToken } : {}),
        ...(readingToken ? { [READING_TOKEN_HEADER]: readingToken } : {}),
      },
      body: payload,
      // A redirect would carry the reading and the identity token to wherever it points.
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    // A control plane that cannot be reached is an audit that did not happen, which is a 2 for
    // the same reason an unreachable server is.
    // Whatever the error quotes, none of the three credentials in the request goes to the log.
    let message = (error as Error).message;
    for (const secret of [token, buildToken, readingToken]) if (secret) message = message.split(secret).join("[redacted]");
    process.stderr.write(`${red("could not reach the control plane:")} ${visibleControls(message)}\n`);
    return EXIT_INCOMPLETE;
  }

  if (!response.ok) {
    const refusal = describeRefusal(response.status, await response.text());
    /*
     * A reading of plugins alone, to a control plane that drops plugins unread, arrives empty and is
     * refused as empty: "at least one server or one failure" would send somebody looking for a
     * server this project never had.
     */
    if (response.status === 422 && refusal.code === "empty_reading" && pluginsSent && servers.length === 0 && body.unreachable.length === 0) {
      process.stderr.write(
        `${red("push failed:")} ${PLUGINS_NOT_RECORDED}, and this reading holds nothing but plugins, so it was refused as empty. ${PLUGINS_NEED}\n`,
      );
      return EXIT_INCOMPLETE;
    }
    /*
     * A plan limit is yellow, not red. It is an administrative fact rather than a failure, and
     * colouring it like a crash is what makes somebody chase a bug that is not there. The exit
     * code is still incomplete: the reading did not land, so this build cannot claim it looked.
     */
    process.stderr.write(`${refusal.planLimit ? yellow("plan limit:") : red("push failed:")} ${refusal.text}\n`);
    return EXIT_INCOMPLETE;
  }

  const verdict = (await response.json()) as IngestResponseBody;
  const lines: string[] = [""];
  /*
   * A project past its plan's limit: from control plane 0.6.0 the reading is recorded in full and
   * nothing is enforced, which an `outside_plan` reason says and exit 0 carries. Its other reasons
   * are what policy would have stopped, not what it stopped, so they are not printed as blocked.
   */
  const notEnforced = verdict.decision.reasons.some((reason) => reason.code === "outside_plan");
  const mark =
    verdict.verdict === "clean" ? green("✓") : verdict.verdict === "drift" || notEnforced ? yellow("!") : red("✗");
  /*
   * Everything below is the control plane's answer, and most of it quotes the audited server:
   * tool names, summaries. Escaped the way the local report escapes them, whatever the control
   * plane did or did not do first.
   */
  const shown = (text: unknown) => visibleControls(String(text ?? ""));
  const heading = notEnforced && verdict.verdict !== "clean" ? `${bold(shown(verdict.verdict))}${dim(", not enforced")}` : bold(shown(verdict.verdict));
  const counted = `${servers.length} server(s)${plugins.length > 0 ? ` and ${plugins.length} plugin(s)` : ""}${pluginServers.length > 0 ? `, with ${pluginServers.length} server(s) of their own` : ""}`;
  lines.push(`${mark} ${heading} ${dim(`· ${shown(origin.project)} · ${counted} · reading ${shown(verdict.readingId).slice(0, 8)}`)}`);
  // Where the record says this came from, so a reading with neither is noticed here and not in an audit.
  if (origin.ref || origin.commit) lines.push(`  ${dim(`at ${shown(origin.ref ?? "a detached commit")}${origin.commit ? ` @ ${shown(origin.commit).slice(0, 7)}` : ""}`)}`);
  const identity = describeIdentity(verdict.identity, build && "hint" in build ? build.hint : undefined);
  if (identity) lines.push(`  ${identity}`);

  for (const change of verdict.changes) {
    // A plugin's member is a file in it, set apart from the key as `check` sets it: after `/` the two read as one path.
    // A plugin server's member too, as `check` prints it: `plugin:linear@acme-tools › linear › search_issues`.
    const joiner = isPluginName(String(change.server ?? "")) || isPluginServerName(String(change.server ?? "")) ? " › " : "/";
    lines.push(
      `  ${change.severity === "high" ? red("●") : change.severity === "medium" ? yellow("●") : dim("●")} ${bold(shown(change.server))}${change.member ? dim(`${joiner}${shown(change.member)}`) : ""}  ${shown(change.summary)}`,
    );
  }
  for (const reason of verdict.decision.reasons) {
    const label = reason.code === "outside_plan" ? yellow("note") : notEnforced ? yellow("would block") : red("blocked");
    lines.push(`  ${label} ${dim(shown(reason.code))}  ${shown(reason.message)}`);
  }
  if (verdict.verdict !== "clean") lines.push("", dim(`Review it at ${shown(verdict.url)}`));
  lines.push("");
  process.stdout.write(lines.join("\n"));

  /*
   * Said here whatever the control plane decided. A server that could not be read was sent and
   * never mentioned, so under a policy that lets an unreachable server warn, the build passed with
   * "clean" and nothing at all said one of its servers had not been looked at. Found by pushing a
   * server that would not start.
   */
  /*
   * One the control plane accepts is still not audited, and is said so by name, with who accepted it
   * and until when: a build that passes on an acceptance says what it passed without. Matched by the
   * name this reading sent, and only against the two lists an acceptance can cover.
   */
  const accepted = new Map((Array.isArray(verdict.accepted) ? verdict.accepted : []).map((entry) => [String(entry?.server ?? ""), entry]));
  const sentServer = (failure: Unreachable) => cutLabel(failure.server, MAX_NAME);
  const sentPluginServer = (failure: Unreachable) => cutLabel(failure.server, MAX_PLUGIN_SERVER_KEY);
  for (const [failure, sent] of [
    ...serverFailures.map((failure) => [failure, sentServer(failure)] as const),
    ...pluginServerFailures.map((failure) => [failure, sentPluginServer(failure)] as const),
  ]) {
    const entry = accepted.get(sent);
    if (!entry) continue;
    const by = entry.grantedBy ? ` by ${visibleControls(String(entry.grantedBy))}` : "";
    const until = entry.until ? ` until ${visibleControls(String(entry.until)).slice(0, 10)}` : "";
    process.stderr.write(
      `${yellow("accepted:")} ${visibleControls(failure.server)} was not audited (${failure.notStarted ? "not started" : AUDIT_FAILURE_LABEL[failure.kind]}), which the control plane accepts${by}${until}.\n`,
    );
  }
  // A config file that could not be read is said as one: "could not be reached" is about a server.
  const unacceptedServers = serverFailures.filter((failure) => !accepted.has(sentServer(failure)) && failure.file !== true);
  const unreadFiles = serverFailures.filter((failure) => failure.file === true);
  const unacceptedPluginServers = pluginServerFailures.filter((failure) => !accepted.has(sentPluginServer(failure)));
  if (unacceptedServers.length > 0) {
    process.stderr.write(
      `${yellow("not read:")} ${unacceptedServers.map((failure) => visibleControls(failure.server)).join(", ")} could not be reached, so ${
        unacceptedServers.length === 1 ? "it was" : "they were"
      } not audited. Whether that fails the build is the control plane's policy.\n`,
    );
  }
  if (unreadFiles.length > 0) {
    process.stderr.write(
      `${yellow("not read:")} ${unreadFiles.map((failure) => visibleControls(failure.server)).join(", ")} could not be read, so no server in ${
        unreadFiles.length === 1 ? "it" : "them"
      } was audited. Whether that fails the build is the control plane's policy.\n`,
    );
  }
  if (unacceptedPluginServers.length > 0) {
    process.stderr.write(
      `${yellow("not audited:")} ${unacceptedPluginServers.map((failure) => visibleControls(failure.server)).join(", ")}, ${
        unacceptedPluginServers.length === 1 ? "a server" : "servers"
      } a plugin brings. The reason for each is in the reading. Whether that fails the build is the control plane's policy.\n`,
    );
  }
  if (pluginFailures.length > 0) {
    process.stderr.write(
      `${yellow("not pinned:")} ${pluginFailures.map((failure) => visibleControls(failure.server)).join(", ")} could not be pinned, so ${
        pluginFailures.length === 1 ? "it was" : "they were"
      } not audited. Whether that fails the build is the control plane's policy.\n`,
    );
  }
  /*
   * A control plane from before plugins answers as if none were sent, because to it none were: it
   * dropped both lists unread. Its verdict is still its verdict on the servers, and stands. Said only
   * when the lists held something: two empty lists dropped is nothing lost.
   */
  if (pluginsSent && verdict.plugins === undefined) {
    process.stderr.write(`${yellow("note:")} ${PLUGINS_NOT_RECORDED}, so the plugins in this reading were not recorded. ${PLUGINS_NEED}\n`);
  }
  /*
   * Unlike plugins, not a note. A plugin's server the control plane dropped unread is one nobody
   * audited, as far as the record goes, and a build that passes on that has passed without looking.
   */
  if (pluginServersSent && verdict.pluginServers === undefined) {
    process.stderr.write(
      `${red("incomplete:")} this control plane does not record the servers plugins bring, so the ${pluginServers.length + unreachablePluginServers.length} in this reading were not recorded. ${PLUGIN_SERVERS_NEED}\n`,
    );
    return EXIT_INCOMPLETE;
  }

  /*
   * A reading pushed from a surface only partly read is sent, so the control plane has what was
   * seen, and is not called finished here: the same exit 2 `check` gives it, unless allowed.
   */
  if (result.partial.length > 0 && options.allowPartial !== true) {
    process.stderr.write(
      `${yellow("incomplete:")} ${result.partial.map((entry) => visibleControls(entry.server)).join(", ")} could not be read in full. Pass --allow-partial to accept that.\n`,
    );
    return EXIT_INCOMPLETE;
  }

  // The server's answer, not ours.
  return verdict.exitCode === 0 ? EXIT_CLEAN : verdict.exitCode === 1 ? EXIT_DRIFT : EXIT_INCOMPLETE;
}
