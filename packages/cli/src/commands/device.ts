/**
 * `stanchit device push` and `stanchit device status`: the MCP servers a developer's own clients are
 * configured with, sent to a control plane under this machine, for an inventory of the fleet.
 *
 * `push` reads a repository in CI. What an agent on a laptop can reach is mostly in its owner's own
 * config files (`~/.claude.json`, Cursor's, Claude Desktop's), which no repository holds and no build
 * reads. Device management (Jamf, Intune, Kandji) runs this on a schedule on each machine instead.
 *
 * Configs only: nothing is started. A scheduled job that started whatever a person's configs name,
 * with their environment and nobody watching, would run the very thing an inventory exists to find,
 * and the inventory needs the definitions, not the tools. Each server goes as its file writes it,
 * through `lockTransport`, as `mcp.lock` would write it: variables and headers by name and never a
 * value, and a credential written literally in a command, an argument, a working directory or a URL
 * left out. Nothing is filled from the environment, so a file reads the same under the MDM's job as
 * in its owner's shell, and no variable's value has a way into what is sent.
 *
 * It also counts which MCP tools the person's agents called, from Claude Code's and Codex's session
 * logs on the machine (`usage/`): per day, project folder, server and tool, how many calls, and
 * nothing else of them. To put a call to a server a project defines, it reads that one config file
 * in the folder the session ran in, and sends the definition of each such server that was called,
 * as it sends the person's own. `--no-usage` (or `STANCHIT_USAGE=off`) leaves the logs and those
 * files unread and the counts out.
 *
 * The person whose machine it is can see what leaves it: the first run says what it reads, what it
 * sends and where, and every send is kept in a file that `device status` prints. What it reads has
 * grown since the first version, so the notice has a version, kept in `device.json`, and a machine
 * told less than it now does is told again.
 *
 * For the runtime hook (`stanchit hook claude-code`), after each report it fetches the list the hook
 * decides from (`GET /api/v1/devices/policy`) and keeps it in `policy.json`; a fetch that fails keeps
 * the list it had and fails nothing. It sends what the hook recorded, as daily counts in the
 * reading's `hook`, to a control plane that has served it a list (`hook/record.ts`).
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { agentConfigFiles, agentConfigFolders, candidateConfigFiles, homePath, MAX_USER_CONFIG_BYTES, readConfigIfPresent } from "../config/discover";
import { CONTROL_REASON, describeServers } from "../config/described";
import { CLIENT_MAP_KEY, readServerEntries } from "../config/parsers";
import type { ConfigFile } from "../config/types";
import type { AccessHints } from "@stanchit/core/config/access";
import { stanchitHome } from "../lib/config-home";
import { hasControl } from "../lib/controls";
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { USER_AGENT, VERSION } from "../lib/version";
import type { ClientKind, LockedTransport } from "../lock/types";
import { writeOwnerOnly } from "../mcp/oauth";
import { boundReason } from "../mcp/types";
import { describeRefusal } from "../report/push-error";
import { collectHookCounts, pendingHookLines, settleHookCounts, type CollectedHook, type HookReport } from "../hook/record";
import { hookLogPath } from "../hook/log";
import { isStale, MAX_POLICY_BYTES, policyPath, readKeptPolicy, readRuntimePolicy, type KeptPolicy } from "../hook/policy";
import { readDeviceUsage, sessionLogFolders, USAGE_LIMITS, usageOffByEnv, type DeviceUsage } from "../usage";
import { refuseApiUrl, UNSENDABLE } from "./push";

export interface DeviceOptions {
  /** `push` or `status`. */
  action: string | undefined;
  apiUrl?: string;
  token?: string;
  /** `status` prints the record as JSON. */
  json?: boolean;
  /** `push`: false (`--no-usage`) reads no session log and sends no tool-call counts. */
  usage?: boolean;
  /** `push`: also says where the servers' variables point, credentials left out (`lib/targets.ts`). */
  targets?: boolean;
  timeoutMs: number;
}

/** One server a person's own config file defines, as a device reading carries it. */
export interface DeviceServer {
  name: string;
  client: ClientKind;
  /** The file, with the home directory written as `~`, as the lock writes `source.file`. */
  file: string;
  /** `local` for a server Claude Code keeps in `~/.claude.json` for one project, `user` for every other. */
  scope: "user" | "local";
  /** For a `local` server: the project folder, as `~/.claude.json` keys it, with the home directory written as `~`. */
  project?: string;
  transport: LockedTransport;
  /** The scopes its config has the client ask for, and with `--targets` where its variables point. */
  access?: AccessHints;
}

/** A file, or an entry in one, that could not be read as a server. */
export interface DeviceProblem {
  file: string;
  reason: string;
}

export interface DeviceConfigs {
  servers: DeviceServer[];
  problems: DeviceProblem[];
  /** The files that exist, absolute: each was read, whether or not it could be understood. */
  filesRead: string[];
  /** Every project folder `~/.claude.json` keys, home written as `~`, with servers of its own or not: what a session's calls are attributed by. */
  claudeProjects: string[];
}

/*
 * The control plane's limits on a device reading. One past them is refused here, by name, before
 * anything is sent; nothing that names a thing is cut to fit, since a cut name is a different server
 * or a different machine to the control plane. A problem's reason is a sentence about a file, and is
 * cut, saying how much was left out.
 */
const MAX_SERVERS = 500;
const MAX_PROBLEMS = 200;
const MAX_NAME = 200;
const MAX_IDENTITY = 255;
const MAX_PROBLEM_FILE = 1_000;
const MAX_PROJECT = 1_000;
const MAX_PROBLEM_REASON = 2_000;

/** The device's id, made once. */
export function devicePath(): string {
  return join(stanchitHome(), "device.json");
}

/** Exactly what the last successful `device push` sent, where to, and what the control plane said. */
export function lastSentPath(): string {
  return join(stanchitHome(), "device-last-sent.json");
}

/**
 * The servers a person's own config files define, read as `--user-configs` reads them and starting
 * nothing. A file that cannot be read, and an entry that names no server that can be described, is a
 * problem; neither stops the rest being read.
 */
export async function readDeviceConfigs(options: { targets: boolean } = { targets: false }): Promise<DeviceConfigs> {
  const home = homedir();
  /*
   * A person's own files, and only those. Both lists start with a project's files under whatever
   * root they are handed; this runs from a folder nobody chose, outside any repository, so none of
   * those is read.
   */
  const named = candidateConfigFiles(home).filter((file) => file.scope === "user");
  const agents = await agentConfigFiles(
    home,
    undefined,
    agentConfigFolders(home).filter((folder) => folder.scope === "user"),
  );
  const files: ConfigFile[] = [...named, ...agents.files];

  const servers: DeviceServer[] = [];
  const problems: DeviceProblem[] = agents.problems.map(({ file, reason }) => ({ file, reason }));
  const filesRead: string[] = [];
  const claudeProjects: string[] = [];
  for (const file of files) {
    const at = homePath(file.path);
    // The reader discovery uses: a regular file within a bound, parsed as its client parses it.
    const read = await readConfigIfPresent(file.path, file.client, { max: MAX_USER_CONFIG_BYTES });
    if (!read.present) continue;
    filesRead.push(file.path);
    if (!read.ok) {
      problems.push({ file: at, reason: read.reason });
      continue;
    }
    const take = (map: unknown, project?: string): void => {
      const where = project === undefined ? "" : ` for the project ${project}`;
      if (project !== undefined && hasControl(project)) {
        for (const entry of readServerEntries(map, CLIENT_MAP_KEY[file.client], file.client)) {
          problems.push({ file: at, reason: `the server ${JSON.stringify(entry.name)}${where} ${CONTROL_REASON}` });
        }
        return;
      }
      const source = { client: file.client, file: at, scope: project === undefined ? ("user" as const) : ("local" as const) };
      const described = describeServers(map, source, options);
      for (const { name, reason } of described.undescribed) problems.push({ file: at, reason: `the server ${JSON.stringify(name)}${where} ${reason}` });
      for (const { name, ...server } of described.servers) servers.push({ name, ...source, ...(project === undefined ? {} : { project }), ...server });
    };
    take(read.value);
    /*
     * The servers `~/.claude.json` keeps for one project each (`projects.<path>.mcpServers`), which is
     * where `claude mcp add` writes without `--scope user`: on a developer's machine, most of Claude
     * Code's. Each goes with the folder it is for, as the file keys it; the folder itself is not read.
     */
    if (file.client === "claude-code") {
      const projects = typeof read.value === "object" && read.value !== null ? (read.value as Record<string, unknown>)["projects"] : undefined;
      if (typeof projects === "object" && projects !== null) {
        for (const [folder, entry] of Object.entries(projects)) {
          const project = isAbsolute(folder) ? homePath(folder) : folder;
          claudeProjects.push(project);
          take(entry, project);
        }
      }
    }
  }
  return { servers, problems, filesRead, claudeProjects };
}

/** A reason or a path on one line: what a control plane refuses becomes a space, as a terminal would show it run together. */
function oneLine(value: string): string {
  let out = "";
  for (const char of value) out += hasControl(char) ? " " : char;
  return out.replace(/ {2,}/g, " ").trim();
}

const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const deviceFile = z.object({ id: z.string().regex(DEVICE_ID) });

/**
 * This machine's id: random, made the first time and kept, so the control plane knows a machine
 * whose hostname changed, and tells apart two that share one. Never derived from the hardware or the
 * person. A file that holds no id is replaced, which the control plane sees as a new device, and said.
 */
async function deviceId(): Promise<{ id: string } | { problem: string }> {
  const path = devicePath();
  let text: string | undefined;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Not replaced: a file that is there and cannot be read may still hold the id.
    if (code !== "ENOENT") return { problem: `${homePath(path)} could not be read (${code ?? (error as Error).message})` };
  }
  if (text !== undefined) {
    let held: unknown;
    try {
      held = JSON.parse(text);
    } catch {
      held = undefined;
    }
    const parsed = deviceFile.safeParse(held);
    if (parsed.success) return { id: parsed.data.id };
    process.stderr.write(`${yellow("note:")} ${visibleControls(homePath(path))} holds no device id, so a new one was made; the control plane will list this machine as a new device.\n`);
  }
  const id = randomUUID();
  try {
    await writeOwnerOnly(path, `${JSON.stringify({ id, createdAt: new Date().toISOString() }, null, 2)}\n`);
  } catch (error) {
    // An id that is not kept is a new device on every run.
    return { problem: `the device id could not be kept in ${homePath(path)}: ${(error as Error).message}` };
  }
  return { id };
}

/** Who this runs as. `userInfo` throws for an account with no entry in the password database, as in some containers. */
function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env["USER"] ?? process.env["USERNAME"] ?? "";
  }
}

/** Whether `device push` has sent anything from this machine: what decides whether to say what it does. */
async function sentBefore(): Promise<boolean> {
  return stat(lastSentPath()).then(
    () => true,
    () => false,
  );
}

/*
 * What the notice before a send has said, by version. 1 said the config files; a machine that has
 * sent and keeps no version was told that much. 2 says the session logs too. The version is kept in
 * `device.json` once a send that followed the notice succeeds, as the first send is what ends the
 * first notice. 3 says Codex's logs, and the config of the projects agents worked in.
 */
const NOTICE_CONFIGS = 1;
const NOTICE_USAGE = 3;

/** The notice version `device.json` keeps, or 0, and whether the notice said that addresses, and the hook's record, are sent too. */
async function noticeGiven(): Promise<{ version: number; targets: boolean; hook: boolean }> {
  try {
    const held = JSON.parse(await readFile(devicePath(), "utf8")) as unknown;
    const kept = typeof held === "object" && held !== null ? (held as Record<string, unknown>) : {};
    const notice = kept["notice"];
    return { version: typeof notice === "number" && Number.isInteger(notice) ? notice : 0, targets: kept["noticeTargets"] === true, hook: kept["noticeHook"] === true };
  } catch {
    return { version: 0, targets: false, hook: false };
  }
}

/** Keeps the notice version in `device.json`, beside the id, which is written back as it was read. */
async function keepNotice(version: number, targets: boolean, hook: boolean): Promise<void> {
  const path = devicePath();
  try {
    const held = JSON.parse(await readFile(path, "utf8")) as unknown;
    // Only a file that holds an id: the next run would otherwise make a new device of this machine.
    if (!deviceFile.safeParse(held).success) return;
    await writeOwnerOnly(path, `${JSON.stringify({ ...(held as Record<string, unknown>), notice: version, ...(targets ? { noticeTargets: true } : {}), ...(hook ? { noticeHook: true } : {}) }, null, 2)}\n`);
  } catch {
    // Not kept, so the notice is given again on the next run, which errs on the side of telling.
  }
}

/** A problem on one line, as a control plane takes it: a reason cut saying how much was left out. */
function sendable({ file, reason }: DeviceProblem): DeviceProblem {
  const flat = oneLine(reason);
  return { file: oneLine(file), reason: flat.length <= MAX_PROBLEM_REASON ? flat : boundReason(flat, MAX_PROBLEM_REASON - 50) };
}

/** What the control plane answers a device reading with. */
const deviceAnswer = z.object({ deviceId: z.string(), servers: z.number(), url: z.string() });

const shownTransport = z.object({ type: z.string(), command: z.string().optional(), args: z.array(z.string()).optional(), url: z.string().optional() });

/** The record `device push` keeps, read back by `device status`. Only what is printed is checked. */
const lastSent = z.object({
  sentAt: z.string(),
  api: z.string(),
  body: z.object({
    device: z.object({ id: z.string(), hostname: z.string(), user: z.string(), os: z.string() }),
    collectorVersion: z.string(),
    servers: z.array(
      z.object({
        name: z.string(),
        client: z.string(),
        file: z.string(),
        project: z.string().optional(),
        transport: shownTransport,
      }),
    ),
    problems: z.array(z.object({ file: z.string(), reason: z.string() })),
    usage: z
      .object({
        window: z.object({ from: z.string(), to: z.string() }),
        rows: z.array(z.object({ day: z.string(), client: z.string(), project: z.string().nullable(), server: z.string(), tool: z.string(), calls: z.number() })),
        // Absent from a send by a version that read no project's config.
        servers: z.array(z.object({ name: z.string(), client: z.string(), file: z.string(), project: z.string(), transport: shownTransport })).optional(),
        unmatched: z.number(),
        problems: z.array(z.object({ file: z.string(), reason: z.string() })),
      })
      .optional(),
    // Absent from a send by a version without the runtime hook, and from a machine where it recorded nothing.
    hook: z
      .object({
        window: z.object({ from: z.string(), to: z.string() }),
        rows: z.array(z.object({ day: z.string(), folder: z.string().nullable(), server: z.string(), tool: z.string(), decision: z.string(), reason: z.string(), count: z.number() })),
      })
      .optional(),
  }),
  response: deviceAnswer.optional(),
});

export async function runDevice(options: DeviceOptions): Promise<ExitCode> {
  if (options.action === "push") return devicePush(options);
  if (options.action === "status") return deviceStatus(options);
  const what = options.action === undefined ? "device needs a command" : `unknown device command "${visibleControls(options.action)}"`;
  process.stderr.write(`${red(`${what}.`)}\n${dim("  stanchit device push      send this machine's own MCP configs to a control plane")}\n${dim("  stanchit device status    show what was last sent")}\n`);
  return EXIT_INCOMPLETE;
}

async function devicePush(options: DeviceOptions): Promise<ExitCode> {
  const apiUrl = (options.apiUrl ?? process.env["STANCHIT_API_URL"] ?? "").replace(/\/+$/, "");
  const token = options.token ?? process.env["STANCHIT_TOKEN"] ?? "";
  if (!apiUrl || !token) {
    const missing = !apiUrl && !token ? "a control plane to send to, and a device token" : !apiUrl ? "a control plane to send to" : "a device token";
    process.stderr.write(
      [
        red(`device push needs ${missing}.`),
        ...(!apiUrl ? [dim("  --api <url> or STANCHIT_API_URL")] : []),
        ...(!token ? [dim("  --token <token> or STANCHIT_TOKEN")] : []),
        "",
      ].join("\n"),
    );
    return EXIT_INCOMPLETE;
  }
  // Where the token may go, and what a header can hold, by push's rules: https, no credentials in the address, no line break.
  const refusal = refuseApiUrl(apiUrl);
  if (refusal) {
    process.stderr.write(`${red("device push refused:")} ${refusal}\n`);
    return EXIT_INCOMPLETE;
  }
  if (UNSENDABLE.test(token)) {
    process.stderr.write(
      `${red("device push refused:")} the device token (${options.token !== undefined ? "--token" : "STANCHIT_TOKEN"}) contains a line break or NUL; a secret saved with a trailing newline is the usual cause\n`,
    );
    return EXIT_INCOMPLETE;
  }
  if (options.token !== undefined) {
    process.stderr.write(`${yellow("note:")} --token is visible to other processes on this machine; prefer STANCHIT_TOKEN.\n`);
  }
  const readUsage = options.usage !== false && !usageOffByEnv();

  const targets = options.targets === true;
  const configs = await readDeviceConfigs({ targets });
  const machine = hostname();
  const user = osUser();

  // Refused by name before anything is sent, or made: see the limits above.
  const refuse = (why: string): ExitCode => {
    process.stderr.write(`${red("device push refused:")} ${why}. Nothing was sent.\n`);
    return EXIT_INCOMPLETE;
  };
  for (const [what, value] of [
    ["this machine's hostname", machine],
    ["the OS user this runs as", user],
  ] as const) {
    if (value.length === 0) return refuse(`${what} could not be read`);
    if (value.length > MAX_IDENTITY) return refuse(`${what} is ${value.length} characters, and a control plane accepts at most ${MAX_IDENTITY}`);
  }
  if (configs.servers.length > MAX_SERVERS) {
    return refuse(`this machine's configs define ${configs.servers.length} servers, and a control plane accepts at most ${MAX_SERVERS} in one reading`);
  }
  if (configs.problems.length > MAX_PROBLEMS) {
    return refuse(`${configs.problems.length} of this machine's configs or their entries could not be read, and a control plane accepts at most ${MAX_PROBLEMS} in one reading`);
  }
  const misnamed = configs.servers.find((server) => server.name.length === 0 || server.name.length > MAX_NAME);
  if (misnamed) {
    const what = misnamed.name.length === 0 ? "a server has an empty name" : `the server ${visibleControls(misnamed.name.slice(0, 80))}… is named with ${misnamed.name.length} characters`;
    return refuse(`${what} in ${visibleControls(misnamed.file)}, and a control plane accepts 1 to ${MAX_NAME}`);
  }
  const longProject = configs.servers.find((server) => server.project !== undefined && server.project.length > MAX_PROJECT);
  if (longProject?.project !== undefined) {
    return refuse(`the project ${visibleControls(longProject.project.slice(0, 80))}… in ${visibleControls(longProject.file)} is ${longProject.project.length} characters, and a control plane accepts at most ${MAX_PROJECT}`);
  }
  const longFile = configs.problems.find((problem) => problem.file.length > MAX_PROBLEM_FILE);
  if (longFile) return refuse(`a config file's path is ${longFile.file.length} characters, and a control plane accepts at most ${MAX_PROBLEM_FILE}`);

  const device = await deviceId();
  if ("problem" in device) return refuse(device.problem);

  /*
   * Recomputed whole for the window on every run, and sent as counts and nothing else. Logs that
   * cannot be read in full are problems of the usage, never a reason to send nothing: the configs go
   * all the same.
   */
  let usage: DeviceUsage | undefined;
  let usageLeftOut: string | undefined;
  if (readUsage) {
    const read = await readDeviceUsage(configs).catch((error: unknown) => ({ omitted: `the session logs could not be read: ${(error as Error).message}` }));
    if ("omitted" in read) usageLeftOut = read.omitted;
    else usage = { ...read.usage, problems: read.usage.problems.map(sendable).map((problem) => ({ ...problem, file: cut(problem.file, MAX_PROBLEM_FILE) })) };
  }

  /*
   * The runtime hook's record goes only to a control plane known to take it: one that served this
   * machine the hook's list (`GET /api/v1/devices/policy`) when this command last ran against it. One
   * from before the hook answers that request 404 and is never sent `hook`, so a reading to it is
   * the reading it has always taken. (A control plane drops a key its reading schema does not know,
   * so this is the safer of two safe answers.) The first report to a new control plane carries none:
   * the list is fetched after a report, and the record waits on the machine for the next.
   */
  const kept = await readKeptPolicy();
  const hookTaken = kept !== undefined && !("problem" in kept) && kept.api === apiUrl;
  let hook: CollectedHook | undefined;
  let hookLeftOut: string | undefined;
  if (hookTaken) {
    const collected = await collectHookCounts().catch((error: unknown) => ({ omitted: `the hook's record could not be read: ${(error as Error).message}` }));
    if (collected !== undefined && "omitted" in collected) hookLeftOut = collected.omitted;
    else hook = collected;
  }

  const body = {
    device: { id: device.id, hostname: machine, user, os: process.platform },
    collectorVersion: VERSION,
    servers: configs.servers,
    // `boundReason` says how much it left out after its cut, so it cuts short of the limit.
    // On one line: a control plane refuses a report whose reasons carry a parser's line breaks.
    problems: configs.problems.map(sendable),
    ...(usage === undefined ? {} : { usage }),
    ...(hook === undefined ? {} : { hook: hook.report }),
  };

  /*
   * Said before the first send, and on every run until one succeeds: what is read, what leaves the
   * machine and for where, and where the copy of it is kept. Said again, once, to a machine that was
   * told less than this run reads. The MDM's log is not something the person reads, which is why the
   * copy, and `device status`, exist.
   */
  const sent = await sentBefore();
  const given = await noticeGiven();
  const told = sent ? Math.max(NOTICE_CONFIGS, given.version) : 0;
  const more = readUsage && told < NOTICE_USAGE;
  // Turned on by whoever manages the machine, so its person is told whenever it first is.
  const moreTargets = targets && !given.targets;
  // Deployed by whoever manages the machine too: told the first time its record is sent.
  const moreHook = hook !== undefined && !given.hook;
  const tell = !sent || more || moreTargets || moreHook;
  if (tell) {
    const read = configs.filesRead.map((path) => visibleControls(homePath(path)));
    const logs = sessionLogFolders()
      .map((path) => visibleControls(homePath(path)))
      .join(" and ");
    process.stderr.write(
      [
        sent
          ? `${yellow("note:")} stanchit device push now ${more ? `reads more than when it last said so: ${told < NOTICE_CONFIGS + 1 ? "Claude Code's and Codex's session logs" : "Codex's session logs"}, and the MCP config of the projects agents worked in` : moreTargets ? "also sends where the variables in your MCP configs point" : "also sends what the runtime hook recorded on this machine"}. Each time it runs, stanchit device push:`
          : `${yellow("note:")} nothing has been sent from this machine yet. Each time it runs, stanchit device push:`,
        `  reads  ${read.length > 0 ? read.join(", ") : "no MCP client config file, as none exists in this home directory"}`,
        "         (each MCP client's own config file in the home directory, with the servers ~/.claude.json keeps",
        `         for each project; ${readUsage ? "it starts no server)" : "it reads no project folder, and it starts no server)"}`,
        ...(readUsage
          ? [
              `         and Claude Code's and Codex's session logs of the last ${USAGE_LIMITS.days} days (${logs}),`,
              "         for the MCP tools their agents called, with the project's own MCP config (.mcp.json, or",
              "         .codex/config.toml) in the folder an agent called one from and those above it, and no other",
              "         file of the project",
            ]
          : []),
        ...(hook !== undefined ? [`         and the runtime hook's record of the MCP tool calls it did not simply allow (${visibleControls(homePath(hookLogPath()))})`] : []),
        "  sends  each server's name, client, file and how it is reached, with environment values, header values",
        "         and credentials left out, and for a server ~/.claude.json keeps for one project, that project",
        `         folder's path; and this machine's hostname (${visibleControls(machine)}), the OS user (${visibleControls(user)}),`,
        `         the OS (${process.platform}) and a random device id${readUsage ? ";" : ""}`,
        ...(targets
          ? [
              "         and where the variables those configs set point (--targets, or STANCHIT_TARGETS): the host, the",
              "         port and the database's name of an address, never its user, password, path or query",
            ]
          : []),
        ...(readUsage
          ? [
              "         and from the session logs only tool names and counts: how many times each MCP tool was called",
              "         each day, by server and project folder, and never a prompt, an argument, a result, a file's",
              "         content or the time of a call; and how each project server that was called is reached, as above",
            ]
          : []),
        ...(hook !== undefined
          ? [
              "         and from the hook's record only names and counts: for each day, folder, server and tool, how many",
              "         calls the hook blocked, would have blocked, or could not check, and why; never an argument or the",
              "         time of a call",
            ]
          : []),
        `  to     ${visibleControls(apiUrl)}`,
        `  keeps  a copy of what it sent in ${visibleControls(homePath(lastSentPath()))}; stanchit device status shows it`,
        readUsage ? "  --no-usage, or STANCHIT_USAGE=off, leaves the session logs unread" : "  it reads no session log (--no-usage or STANCHIT_USAGE=off)",
        "",
      ].join("\n"),
    );
  }
  for (const problem of [...body.problems, ...(usage?.problems ?? [])]) {
    process.stderr.write(`${yellow("not read:")} ${visibleControls(problem.file)}: ${visibleControls(problem.reason)}\n`);
  }
  if (usageLeftOut !== undefined) process.stderr.write(`${yellow("tool calls not sent:")} ${visibleControls(usageLeftOut)}\n`);
  for (const problem of hook?.problems ?? []) process.stderr.write(`${yellow("hook record:")} ${visibleControls(problem)}\n`);
  if (hookLeftOut !== undefined) process.stderr.write(`${yellow("hook decisions not sent:")} ${visibleControls(hookLeftOut)}\n`);

  const payload = JSON.stringify(body);
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/v1/devices/reading`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "user-agent": USER_AGENT },
      body: payload,
      // A redirect would carry the reading, and every header but `authorization`, wherever it points.
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    // Whatever the error quotes, the token does not go to the log.
    const message = (error as Error).message.split(token).join("[redacted]");
    process.stderr.write(`${red("could not reach the control plane:")} ${visibleControls(message)}\n`);
    return EXIT_INCOMPLETE;
  }
  if (!response.ok) {
    const refused = describeRefusal(response.status, await response.text());
    process.stderr.write(`${refused.planLimit ? yellow("plan limit:") : red("device push failed:")} ${refused.text}\n`);
    // A collector or read token is a real token for the wrong job, which reads as a broken one.
    if (response.status === 403) process.stderr.write(`${dim("  device push takes a device token, issued in the dashboard as one; a collector token is refused.")}\n`);
    if (response.status === 404) process.stderr.write(`${dim("  A control plane that does not take readings from developer machines answers 404.")}\n`);
    return EXIT_INCOMPLETE;
  }

  const parsed = deviceAnswer.safeParse(await response.json().catch(() => undefined));
  const answer = parsed.success ? parsed.data : undefined;
  const record = { sentAt: new Date().toISOString(), api: apiUrl, body, ...(answer ? { response: answer } : {}) };
  try {
    await writeOwnerOnly(lastSentPath(), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    // Sent all the same, so not a failure of the run; the person just cannot see it here.
    process.stderr.write(`${red("not kept:")} the copy of what was sent could not be written to ${visibleControls(homePath(lastSentPath()))}: ${visibleControls((error as Error).message)}\n`);
  }
  if (tell && (readUsage || targets || hook !== undefined)) await keepNotice(readUsage ? NOTICE_USAGE : Math.max(NOTICE_CONFIGS, given.version), targets || given.targets, hook !== undefined || given.hook);
  // Taken, so its lines leave `hook.jsonl`, and its counts are kept to be sent again for their days.
  const hookUnsettled = hook === undefined ? undefined : await settleHookCounts(hook);
  // After the report, so a control plane that cannot serve the list has still taken the reading.
  const list = await refreshPolicy(apiUrl, token, options.timeoutMs);

  const lines = [`${green("✓")} sent ${body.servers.length} server(s) from ${bold(visibleControls(machine))} to ${visibleControls(apiUrl)}`];
  if (usage) {
    const calls = usage.rows.reduce((sum, row) => sum + row.calls, 0) + usage.unmatched;
    const unmatched = usage.unmatched > 0 ? `, ${usage.unmatched} of them to a server no config it read names` : "";
    lines.push(`  and ${calls} MCP tool call(s) counted from session logs, ${usage.window.from} to ${usage.window.to}${unmatched}`);
  }
  if (hook !== undefined) lines.push(`  and ${hookCount(hook.report)} decision(s) of the runtime hook, ${hook.report.window.from} to ${hook.report.window.to}`);
  if (answer) {
    // The control plane's words, escaped like any text this tool did not write.
    if (answer.servers !== body.servers.length) lines.push(`  ${yellow("note:")} the control plane recorded ${answer.servers} of them`);
    lines.push(`  ${dim(visibleControls(answer.url))}`);
  } else {
    lines.push(`  ${yellow("note:")} the control plane took the reading, and its answer did not say where to see it`);
  }
  if (hookUnsettled !== undefined) lines.push(`  ${yellow("note:")} ${visibleControls(hookUnsettled)}`);
  lines.push(...listLines(list, kept));
  process.stdout.write(`${lines.join("\n")}\n`);
  return EXIT_CLEAN;
}

function hookCount(report: HookReport): number {
  return report.rows.reduce((sum, row) => sum + row.count, 0);
}

type Refreshed = { kept: KeptPolicy } | { failed: string; notServed?: true };

/**
 * Fetches the runtime hook's list and keeps it, written whole beside the old one and renamed over
 * it. Whatever goes wrong, the list already on the machine stays, and the reading stands.
 */
async function refreshPolicy(apiUrl: string, token: string, timeoutMs: number): Promise<Refreshed> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/v1/devices/policy`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": USER_AGENT },
      // As for the reading: a redirect would take the token with it.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { failed: `the control plane could not be reached for it: ${(error as Error).message.split(token).join("[redacted]")}` };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return { failed: "this control plane serves no list to developer machines (404); it predates the runtime hook", notServed: true };
  }
  if (!response.ok) return { failed: describeRefusal(response.status, (await response.text().catch(() => "")).split(token).join("[redacted]")).text };
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_POLICY_BYTES) {
    await response.body?.cancel().catch(() => {});
    return { failed: `the list is larger than the ${MAX_POLICY_BYTES / 1024 / 1024} MiB this version keeps` };
  }
  const text = await response.text().catch(() => undefined);
  if (text === undefined) return { failed: "the control plane's answer could not be read" };
  if (text.length > MAX_POLICY_BYTES) return { failed: `the list is larger than the ${MAX_POLICY_BYTES / 1024 / 1024} MiB this version keeps` };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { failed: "the control plane's answer is not JSON" };
  }
  const policy = readRuntimePolicy(value);
  if ("problem" in policy) return { failed: `the list is not one this version of stanchit reads: ${policy.problem}` };
  const kept: KeptPolicy = { ...policy, fetchedAt: new Date().toISOString(), api: apiUrl };
  try {
    await writeOwnerOnly(policyPath(), `${JSON.stringify(kept, null, 2)}\n`);
  } catch (error) {
    return { failed: `it could not be kept in ${homePath(policyPath())}: ${(error as Error).message}` };
  }
  return { kept };
}

/**
 * What the push says of the list. A control plane from before the hook is said only to a machine
 * that uses the hook (it has a list or a record): on every other, a push to one reads as it always has.
 */
function listLines(list: Refreshed, before: KeptPolicy | { problem: string } | undefined): string[] {
  if ("kept" in list) {
    const { hook, servers } = list.kept;
    return [`  ${dim(`runtime hook list: ${servers.length} server(s), ${hook.mode}, a call it cannot decide: ${hook.onUnknown}; kept in ${homePath(policyPath())}`)}`];
  }
  const inUse = before !== undefined || existsSync(hookLogPath());
  if (list.notServed === true && !inUse) return [];
  const stays =
    before === undefined
      ? "There is none on this machine, so the hook allows every MCP tool call."
      : "problem" in before
        ? `The one on this machine cannot be read (${before.problem}), so the hook treats every call as one it cannot decide.`
        : `The one fetched ${before.fetchedAt || "before"} stays in place.`;
  return [`  ${yellow("note:")} the runtime hook's list was not refreshed: ${visibleControls(list.failed)}. ${visibleControls(stays)}`];
}

/** A path within a bound, said to be cut. */
function cut(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** How a server is reached, on one line: the command and its arguments, or the address. */
function reached(transport: { type: string; command?: string; args?: string[]; url?: string }): string {
  return transport.type === "stdio" ? [transport.command ?? "", ...(transport.args ?? [])].join(" ") : `${transport.url ?? ""}`;
}

/**
 * The tool calls a record sent: by client and project, each tool's calls across the window and on how
 * many days, then what could not be matched to a server and what could not be read.
 */
function usageLines(usage: z.infer<typeof lastSent>["body"]["usage"], shown: (value: string) => string): string[] {
  if (usage === undefined) return [dim("No tool calls were sent: no session log was read for this send.")];
  const total = usage.rows.reduce((sum, row) => sum + row.calls, 0) + usage.unmatched;
  const lines = [`${total} MCP tool call(s) from session logs, ${shown(usage.window.from)} to ${shown(usage.window.to)} (UTC)`];
  const groups = new Map<string, Map<string, { server: string; tool: string; calls: number; days: Set<string> }>>();
  for (const row of usage.rows) {
    const group = JSON.stringify([row.client, row.project]);
    const tools = groups.get(group) ?? new Map();
    groups.set(group, tools);
    const key = JSON.stringify([row.server, row.tool]);
    const counted = tools.get(key) ?? { server: row.server, tool: row.tool, calls: 0, days: new Set<string>() };
    counted.calls += row.calls;
    counted.days.add(row.day);
    tools.set(key, counted);
  }
  for (const [group, tools] of groups) {
    const [client, project] = JSON.parse(group) as [string, string | null];
    lines.push(`  ${bold(shown(client))} ${dim("·")} ${project === null ? "no project folder" : `project ${shown(project)}`}`);
    const counted = [...tools.values()];
    const servers = Math.max(...counted.map((entry) => entry.server.length));
    const names = Math.max(...counted.map((entry) => entry.tool.length));
    for (const entry of counted) {
      lines.push(`    ${shown(entry.server.padEnd(servers))}  ${shown(entry.tool.padEnd(names))}  ${entry.calls} call(s) on ${entry.days.size} day(s)`);
    }
  }
  if (usage.unmatched > 0) lines.push(`  ${usage.unmatched} call(s) to a server no config it read names`);
  // Sent beside the counts, so shown beside them: everything a send carried can be read here.
  if (usage.servers !== undefined && usage.servers.length > 0) {
    lines.push(`  ${usage.servers.length} of those servers from projects' own configs, sent with how each is reached`);
    for (const server of usage.servers) lines.push(`    ${shown(server.name)} ${dim(shown(server.file))}  ${shown(reached(server.transport))}`);
  }
  for (const problem of usage.problems) lines.push(`  ${yellow(shown(problem.file))}: ${shown(problem.reason)}`);
  return lines;
}

/** How long ago a time was, in words. */
function age(ms: number): string {
  const hours = Math.max(0, Math.floor(ms / 3_600_000));
  return hours < 48 ? `${hours} hour(s) old` : `${Math.floor(hours / 24)} day(s) old`;
}

/**
 * The runtime hook on this machine: the list it decides from, how old it is and what it says, and
 * the decisions it recorded that no report has carried yet. Nothing when the hook was never in use.
 */
async function hookStatus(now: Date = new Date()): Promise<string[]> {
  const kept = await readKeptPolicy();
  const pending = await pendingHookLines();
  if (kept === undefined && pending.total === 0 && !existsSync(hookLogPath())) return [];
  const lines = [bold("Runtime hook")];
  if (kept === undefined) {
    lines.push(`  list      none on this machine yet: stanchit device push keeps the one the control plane serves; until then the hook allows every MCP tool call`);
  } else if ("problem" in kept) {
    lines.push(`  list      ${visibleControls(homePath(policyPath()))} cannot be read (${visibleControls(kept.problem)}), so the hook treats every call as one it cannot decide`);
  } else {
    const made = Date.parse(kept.generatedAt);
    lines.push(`  list      ${kept.servers.length} server(s), made ${visibleControls(kept.generatedAt)} (${age(now.getTime() - made)}), from ${visibleControls(kept.api || "an unknown control plane")}`);
    lines.push(`  mode      ${kept.hook.mode}; a call it cannot decide: ${kept.hook.onUnknown}`);
    if (isStale(kept, now)) lines.push(`  ${yellow("stale")}     older than ${kept.staleAfterHours} hours, so the hook treats every call as one it cannot decide (${kept.hook.mode === "report-only" ? "allowed" : kept.hook.onUnknown === "deny" ? "denied" : "allowed"})`);
  }
  if (pending.total === 0) lines.push(`  not sent  no decision`);
  else {
    const decisions = [...pending.byDecision].map(([decision, count]) => `${count} ${decision}`).join(", ");
    const reasons = [...pending.byReason].map(([reason, count]) => `${count} ${reason}`).join(", ");
    lines.push(`  not sent  ${pending.total} decision(s) on ${pending.days.size} day(s): ${decisions} (${reasons})`);
  }
  return lines;
}

async function deviceStatus(options: DeviceOptions): Promise<ExitCode> {
  const path = lastSentPath();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      process.stderr.write(`${red("device status:")} ${visibleControls(homePath(path))} could not be read (${code ?? (error as Error).message})\n`);
      return EXIT_INCOMPLETE;
    }
    if (options.json) process.stdout.write("null\n");
    else {
      process.stdout.write(`Nothing has been sent from this machine by stanchit device push.\n${dim(`A copy of what it sends is kept in ${visibleControls(homePath(path))}.`)}\n`);
      const hook = await hookStatus();
      if (hook.length > 0) process.stdout.write(`\n${hook.join("\n")}\n`);
    }
    return EXIT_CLEAN;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const parsed = lastSent.safeParse(raw);
  if (!parsed.success) {
    process.stderr.write(`${red("device status:")} ${visibleControls(homePath(path))} does not hold a record of what was sent\n`);
    return EXIT_INCOMPLETE;
  }
  // As kept, every field, and not as read back here.
  if (options.json) {
    process.stdout.write(`${JSON.stringify(raw, null, 2)}\n`);
    return EXIT_CLEAN;
  }

  // Everything below is from a file, some of it a config file's text or the control plane's: escaped.
  const shown = (value: string) => visibleControls(value);
  const { body, response } = parsed.data;
  const lines = [
    `${bold("Last sent")} ${shown(parsed.data.sentAt)} to ${shown(parsed.data.api)}`,
    `  device   ${shown(body.device.id)}${response ? dim(` (${shown(response.deviceId)} on the control plane)`) : ""}`,
    `  machine  ${shown(body.device.hostname)} · ${shown(body.device.user)} · ${shown(body.device.os)}`,
    `  by       stanchit ${shown(body.collectorVersion)}`,
  ];
  if (response) lines.push(`  see      ${shown(response.url)}`);
  lines.push("", `${body.servers.length} server(s)${response && response.servers !== body.servers.length ? `, ${response.servers} recorded` : ""}`);
  // By client, file and, for one Claude Code keeps for a single project, that project; in the order they were read.
  const byFile = new Map<string, typeof body.servers>();
  for (const server of body.servers) {
    const key = `${server.client}\u0000${server.file}\u0000${server.project ?? ""}`;
    byFile.set(key, [...(byFile.get(key) ?? []), server]);
  }
  for (const servers of byFile.values()) {
    const first = servers[0];
    if (first === undefined) continue;
    const project = first.project === undefined ? "" : ` ${dim("·")} project ${shown(first.project)}`;
    lines.push(`  ${bold(shown(first.client))} ${dim(shown(first.file))}${project}`);
    const width = Math.max(...servers.map((server) => server.name.length));
    const types = Math.max(...servers.map((server) => server.transport.type.length));
    for (const server of servers) {
      lines.push(`    ${shown(server.name.padEnd(width))}  ${dim(shown(server.transport.type.padEnd(types)))}  ${shown(reached(server.transport))}`);
    }
  }
  if (body.problems.length > 0) {
    lines.push("", `${body.problems.length} problem(s)`);
    for (const problem of body.problems) lines.push(`  ${yellow(shown(problem.file))}: ${shown(problem.reason)}`);
  }
  lines.push("", ...usageLines(body.usage, shown));
  if (body.hook !== undefined) {
    const decisions = new Map<string, number>();
    for (const row of body.hook.rows) decisions.set(row.decision, (decisions.get(row.decision) ?? 0) + row.count);
    const total = [...decisions.values()].reduce((sum, count) => sum + count, 0);
    lines.push("", `${total} decision(s) of the runtime hook sent, ${shown(body.hook.window.from)} to ${shown(body.hook.window.to)} (UTC)${total > 0 ? `: ${[...decisions].map(([decision, count]) => `${count} ${shown(decision)}`).join(", ")}` : ""}`);
  }
  lines.push("", dim(`Kept in ${shown(homePath(path))}.`));
  const hook = await hookStatus();
  if (hook.length > 0) lines.push("", ...hook);
  process.stdout.write(`${lines.join("\n")}\n`);
  return EXIT_CLEAN;
}
