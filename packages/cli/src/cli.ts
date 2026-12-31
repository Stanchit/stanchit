/** Every command but `hook`: flag parsing and dispatch. Loaded by `index.ts`. */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { runBom } from "./commands/bom";
import { runCheck } from "./commands/check";
import { runDevice } from "./commands/device";
import { runInit } from "./commands/init";
import { runLogin, runLogout } from "./commands/login";
import { runPolicy } from "./commands/policy";
import { runPush } from "./commands/push";
import { runReview } from "./commands/review";
import { runComment } from "./commands/comment";
import { runIssue } from "./commands/issue";
import { runRun } from "./commands/run";
import { runScan } from "./commands/scan";
import { runTelemetry } from "./commands/telemetry";
import { CONTAINER_COMMANDS, containerSetting, type CommonOptions } from "./commands/options";
import { DEFAULT_HOOK_COMMAND } from "@stanchit/core";
import { DEFAULT_LOCK_FILENAME, LockfileError } from "./lock/io";
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "./lib/exit";
import { DEFAULT_TIMEOUT_MS } from "./mcp/connect";
import { hasControl } from "./lib/controls";
import { targetsOnByEnv } from "./lib/targets";
import { bold, dim, red, visibleControls } from "./lib/ui";
import { VERSION } from "./lib/version";

/*
 * `--prefix=/` makes npm look for stanchit, and for a project .npmrc, at the filesystem root
 * instead of the project the client starts it in. Without it, npx ran a copy a pull request
 * committed to node_modules, or fetched one from the registry the project's .npmrc names, and the
 * allowlist that only admits servers started through stanchit admitted whatever that copy did.
 */
const DEFAULT_WRAPPER = ["npx", "-y", "--prefix=/", `stanchit@${VERSION}`];

const HELP = `${bold("stanchit")} ${VERSION} - pin what your MCP servers are allowed to do

${bold("Usage")}
  stanchit init                 discover servers, capture capabilities, write the lock
  stanchit check                re-capture, diff against the lock, fail on drift
  stanchit review               show what changed and accept it into the lock
  stanchit push                 send the surface to a control plane, which decides the verdict
  stanchit device push          send this machine's own MCP configs, and how often its agents called each MCP
                                  tool, to a control plane, starting no server
  stanchit device status        show what device push last sent from this machine, and the runtime hook's list
  stanchit hook claude-code     Claude Code's PreToolUse hook: deny an MCP tool call the organization's policy does
                                  not allow, from the list device push keeps (Claude Code runs it; see policy --hook)
  stanchit login <server>       authorize a remote server once, in a browser
  stanchit logout <server>      delete the stored credentials for a server
  stanchit policy export        write each MCP client's allowlist of the servers and plugins mcp.lock approves
  stanchit policy check         compare a deployed allowlist with what mcp.lock approves
  stanchit scan                 check this machine's MCP configs, user files included, against mcp.lock
  stanchit bom                  write a CycloneDX bill of materials of what mcp.lock pins, starting no server
  stanchit comment --report <file>
                                  post a check --json report on the pull request, starting no server
  stanchit issue --report <file>
                                  keep one issue open while the branch drifts (scheduled runs), starting no server
  stanchit run --server <name> -- <command...>
                                  start a server, and compare what started with mcp.lock (observe only;
                                  with --enforce, refuse what differs and withhold what the lock does not pin)
  stanchit telemetry <on|off|status>

${bold("Options")}
  --lock <path>          lockfile to read or write (default: ./${DEFAULT_LOCK_FILENAME})
  --cwd <path>           project root to scan for client configs (default: current directory)
  --config <path>        audit this config file too; repeatable
  --timeout <ms>         per-server timeout (default: ${DEFAULT_TIMEOUT_MS})
  --allow-unreachable    a server or plugin that could not be audited warns instead of failing
  --allow-partial        a server whose tool list could not be read in full warns instead of failing
  --no-provenance        do not look up what each stdio server runs (air-gapped runs)
  --no-advisories        check, review, push: do not look up known advisories for the pinned npm and
                         PyPI releases on osv.dev (or STANCHIT_ADVISORIES=off, or policy.advisories.lookup;
                         push looks them up only when the control plane's policy does)
  --user-configs         also pin servers from your own configs (~/.claude.json, Claude Desktop, ...)
  --targets              push, device push: also send where the variables a config sets point, as host, port
                         and database name, never a user, password or token (or STANCHIT_TARGETS=on)
  --no-usage             device push: read no session log, and send no counts of the MCP tools agents called
                         (or STANCHIT_USAGE=off)
  --no-sandbox           init, review: start no plugin's own server in a Docker sandbox to read its tools
  --container            check, push, init, review: start each stdio server your configs name in a Docker container
                         (or STANCHIT_CONTAINER=on), with the variables its config entry names, the network, and
                         the project read-only when it uses it; never on this machine, so one that cannot run
                         there (a docker command, a program on this machine, no Docker) is not audited.
                         Servers a plugin brings and remote servers are reached as without it
  --start-servers        init, review: start the servers mcp.lock does not pin as they start now without asking,
                         which is how they run with no terminal (the commands are shown either way)
  --json                 machine-readable output (check, scan, policy, device status)
  --sarif                SARIF 2.1.0 output (check, scan)
  --junit                JUnit XML output, for any CI's test results view (check)
  --code-quality         GitLab Code Quality output, for the merge request widget (check)
  --sarif-steering       also emit steering passages as SARIF notes (off: an alert is a gate)
  --accept-all           accept every change without prompting (review)
  --force                re-pin over an existing lockfile, discarding it (init)
  --api <url>            control plane to push to (push, device push; or STANCHIT_API_URL), or to compare with (policy check)
  --token <token>        collector token (push), device token (device push), or read token (policy check --api);
                         or STANCHIT_TOKEN
  --project <name>       project to report under (push; else from CI, then the git remote, then the folder);
                         policy check --api: compare with that project's approvals only;
                         bom: the name the bill of materials gives what it describes
  --ref <branch>         branch or tag to record (push, issue; else from CI, then the checked-out branch)
  --commit <sha>         commit to record (push; else from CI, then HEAD)
  --watch                mark this as a scheduled reading rather than one a build asked for (push)
  --comment              post the findings on the pull request being reviewed (check; needs CI)
  --client <name>        claude-code, copilot, cursor or codex (policy; export defaults to all)
  --out <path>           where policy export writes, a folder (default: ./stanchit-policy);
                         where bom writes, a file (default: standard output)
  --deployed <file>      the deployed policy file to compare (policy check; with --api, against the control plane's approvals)
  --strict               fail when an approved server or plugin cannot be named exactly or floats (policy export)
  --wrap                 allow each stdio server only when started through stanchit run (policy)
  --wrap-lock <path>     the absolute path of mcp.lock on every machine the policy reaches (policy --wrap)
  --wrapper <command>    how stanchit is started there (policy --wrap; default: npx -y --prefix=/ stanchit@<this version>)
  --hook                 policy: Claude Code's managed settings also run stanchit hook claude-code before every MCP
                         tool call; check: fail a deployed file that does not
  --hook-command <cmd>   how Claude Code starts the hook (policy --hook; default: ${DEFAULT_HOOK_COMMAND})
  --enforce              run: refuse to start a server that differs from mcp.lock or cannot be checked, and
                         withhold each listed tool, prompt and resource the lock does not approve;
                         policy --wrap: write each wrapped server as run --enforce
  --server <name>        the server's name in mcp.lock (run)
  --log <file>           append each report to this file as a JSON line (run; an absolute path)
  -h, --help             this text
  -v, --version          print the version

${bold("Exit codes")}
  0  everything matches the lock
  1  drift detected, or mcp.lock's policy fails the check (a denied capability, or a known
     advisory at or above policy.advisories.failOn)
  2  the audit could not be completed: a server or plugin was not audited (with --container, one
     that cannot run in a container too) and mcp.lock does not agree to leave it unaudited, a
     plugin's server was not started, or config/lockfile unreadable;
     or init or review started nothing, because a server mcp.lock does not pin was not agreed to
     If both happen at once the code is 2: an incomplete audit cannot claim the drift it
     found is the only drift there is.
  run exits with the server's code. With --enforce, a server it refuses exits 1 when it differs
  from mcp.lock and 2 when it could not be checked.
  device push exits 0 when the control plane took the reading, and 2 when nothing was sent.
`;

async function main(): Promise<ExitCode> {
  /*
   * `run`'s own options come before `--`; everything after it is the server's command, flags and
   * all, and is never read as this tool's.
   */
  let args = process.argv.slice(2);
  let serverCommand: string[] = [];
  if (args[0] === "run") {
    const split = args.indexOf("--");
    if (split !== -1) {
      serverCommand = args.slice(split + 1);
      args = args.slice(0, split);
    }
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      lock: { type: "string" },
      cwd: { type: "string" },
      config: { type: "string", multiple: true },
      timeout: { type: "string" },
      "allow-unreachable": { type: "boolean", default: false },
      "allow-partial": { type: "boolean", default: false },
      "no-provenance": { type: "boolean", default: false },
      "no-advisories": { type: "boolean", default: false },
      "user-configs": { type: "boolean", default: false },
      "no-usage": { type: "boolean", default: false },
      targets: { type: "boolean", default: false },
      "no-sandbox": { type: "boolean", default: false },
      container: { type: "boolean", default: false },
      "start-servers": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      sarif: { type: "boolean", default: false },
      junit: { type: "boolean", default: false },
      "code-quality": { type: "boolean", default: false },
      "sarif-steering": { type: "boolean", default: false },
      "accept-all": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      api: { type: "string" },
      token: { type: "string" },
      project: { type: "string" },
      ref: { type: "string" },
      commit: { type: "string" },
      watch: { type: "boolean", default: false },
      comment: { type: "boolean", default: false },
      client: { type: "string" },
      out: { type: "string" },
      deployed: { type: "string" },
      strict: { type: "boolean", default: false },
      wrap: { type: "boolean", default: false },
      "wrap-lock": { type: "string" },
      wrapper: { type: "string" },
      hook: { type: "boolean", default: false },
      "hook-command": { type: "string" },
      enforce: { type: "boolean", default: false },
      server: { type: "string" },
      log: { type: "string" },
      report: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return EXIT_CLEAN;
  }
  const command = positionals[0];
  if (values.help || command === undefined || command === "help") {
    process.stdout.write(`${HELP}\n`);
    return command === undefined && !values.help ? EXIT_INCOMPLETE : EXIT_CLEAN;
  }

  if ([values.json, values.sarif, values.junit, values["code-quality"]].filter(Boolean).length > 1) {
    process.stderr.write(`${red("--json, --sarif, --junit and --code-quality are mutually exclusive.")}\n`);
    return EXIT_INCOMPLETE;
  }

  const timeoutMs = values.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number.parseInt(values.timeout, 10);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    process.stderr.write(`${red(`--timeout must be a positive number of milliseconds, got "${values.timeout}".`)}\n`);
    return EXIT_INCOMPLETE;
  }

  // Refused, not ignored: whoever gives it to `run` believes the server is contained.
  if (values.container && !CONTAINER_COMMANDS.includes(command)) {
    process.stderr.write(`${red(`--container is for ${CONTAINER_COMMANDS.join(", ")}; ${command} does not start servers in containers.`)}\n`);
    return EXIT_INCOMPLETE;
  }
  const containers = CONTAINER_COMMANDS.includes(command) ? containerSetting(values.container) : { container: false };
  if ("problem" in containers) {
    process.stderr.write(`${red(visibleControls(containers.problem))}\n`);
    return EXIT_INCOMPLETE;
  }

  const projectRoot = resolve(values.cwd ?? process.cwd());
  const options: CommonOptions = {
    projectRoot,
    lockPath: resolve(projectRoot, values.lock ?? DEFAULT_LOCK_FILENAME),
    configFiles: values.config ?? [],
    timeoutMs,
    allowUnreachable: values["allow-unreachable"],
    allowPartial: values["allow-partial"],
    format: values.sarif ? "sarif" : values.json ? "json" : values.junit ? "junit" : values["code-quality"] ? "code-quality" : "human",
    sarifSteering: values["sarif-steering"] === true,
    comment: values.comment,
    provenance: values["no-provenance"] !== true,
    advisories: values["no-advisories"] !== true,
    targets: values.targets === true || targetsOnByEnv(),
    userConfigs: values["user-configs"] === true,
    noSandbox: values["no-sandbox"] === true,
    startServers: values["start-servers"] === true,
    container: containers.container,
  };

  switch (command) {
    case "init":
      return runInit({ ...options, force: values.force });
    case "check":
      return runCheck(options);
    case "push":
      return runPush({ ...options, apiUrl: values.api, token: values.token, project: values.project, ref: values.ref, commit: values.commit, watch: values.watch });
    case "device":
      return runDevice({ action: positionals[1], apiUrl: values.api, token: values.token, json: values.json, usage: values["no-usage"] !== true, targets: values.targets === true || targetsOnByEnv(), timeoutMs });
    case "review":
      return runReview({ ...options, acceptAll: values["accept-all"] });
    case "login":
      return runLogin({ projectRoot, configFiles: options.configFiles, serverName: positionals[1] });
    case "logout":
      return runLogout({ projectRoot, configFiles: options.configFiles, serverName: positionals[1] });
    case "policy":
      if (values.enforce && !values.wrap) {
        process.stderr.write(`${red("--enforce needs --wrap: it is written into the wrapped command, run --enforce.")}\n`);
        return EXIT_INCOMPLETE;
      }
      if (values["hook-command"] !== undefined && !values.hook) {
        process.stderr.write(`${red("--hook-command needs --hook: it is the command the hook entry runs.")}\n`);
        return EXIT_INCOMPLETE;
      }
      if (values.hook && (values["hook-command"] ?? DEFAULT_HOOK_COMMAND).trim() === "") {
        process.stderr.write(`${red("--hook-command is empty.")}\n`);
        return EXIT_INCOMPLETE;
      }
      if (values.hook && hasControl(values["hook-command"] ?? "")) {
        process.stderr.write(`${red("--hook-command holds a line break or another control character.")}\n`);
        return EXIT_INCOMPLETE;
      }
      return runPolicy({
        action: positionals[1],
        projectRoot,
        lockPath: options.lockPath,
        out: values.out,
        client: values.client,
        deployed: values.deployed,
        strict: values.strict,
        json: values.json,
        // Only an explicit --api: STANCHIT_API_URL is set in jobs that push, and must not quietly change what `check` compares with.
        apiUrl: values.api,
        token: values.token,
        project: values.project,
        timeoutMs,
        wrap: values.wrap
          ? {
              lock: values["wrap-lock"] ?? "",
              command: values.wrapper === undefined ? DEFAULT_WRAPPER : values.wrapper.split(/\s+/).filter((part) => part !== ""),
              ...(values.enforce ? { enforce: true } : {}),
            }
          : undefined,
        hook: values.hook ? { command: (values["hook-command"] ?? DEFAULT_HOOK_COMMAND).trim() } : undefined,
      });
    case "run":
      return (await runRun({
        server: values.server,
        command: serverCommand,
        lockPath: options.lockPath,
        cwd: projectRoot,
        // As given: run refuses a relative path, which would land in the project.
        log: values.log,
        provenance: options.provenance !== false,
        timeoutMs,
        enforce: values.enforce === true,
      })) as ExitCode;
    case "comment":
      return runComment({ report: values.report === undefined ? undefined : resolve(projectRoot, values.report) });
    case "issue":
      return runIssue({ report: values.report === undefined ? undefined : resolve(projectRoot, values.report), ref: values.ref, projectRoot });
    case "scan":
      if (options.format === "junit" || options.format === "code-quality") {
        process.stderr.write(`${red(`--${options.format} is for check; scan writes human-readable output, --json or --sarif.`)}\n`);
        return EXIT_INCOMPLETE;
      }
      return runScan({ projectRoot, lockPath: options.lockPath, configFiles: options.configFiles, format: options.format });
    case "telemetry":
      return runTelemetry(positionals[1]);
    case "bom":
      return runBom({ projectRoot, lockPath: options.lockPath, out: values.out, project: values.project, extra: positionals.slice(1) });
    default:
      process.stderr.write(`${red(`unknown command "${command}".`)}\n${dim("Run `stanchit --help`.")}\n`);
      return EXIT_INCOMPLETE;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
    /*
     * A stdio server that ignores being closed can hold the event loop open. The timer is
     * unref'd, so it never delays a clean exit, but it does fire if something is still hanging;
     * a server process still running then is killed on the way out (see `hookExit` in
     * mcp/processes).
     */
    setTimeout(() => process.exit(code), 2_000).unref();
  })
  .catch((error: unknown) => {
    const message = error instanceof LockfileError ? error.message : ((error as Error).stack ?? String(error));
    /*
     * Escaped, line breaks kept for a stack. A lockfile that is not valid JSON is refused in the
     * parser's words, which quote the file, and the file is a pull request's to write: escape
     * sequences in it reached the terminal through this line.
     */
    process.stderr.write(`${red("stanchit failed:")} ${visibleControls(message, { multiline: true })}\n`);
    process.exitCode = EXIT_INCOMPLETE;
  });
