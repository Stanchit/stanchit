/**
 * `stanchit review` -- show what moved and accept it into the lock.
 *
 * Acceptance is per server, not per change. A server's entry carries one digest over its whole
 * surface, so accepting half of what a server now reports would write an entry that no server
 * ever served -- a lock that looks reviewed and matches nothing.
 */
import { createInterface } from "node:readline/promises";
import { steeringSignals, surfaceCapabilities, surfaceText } from "@stanchit/core";
import { agreeable, captureAll, compareWithLock, describeLaunch, describeProvenance, LaunchesNotStarted, pluginSteering, type CaptureResult, unagreedFailures, unrecordedLaunch, unrecordedProvenance } from "../audit";
import type { Change } from "../diff/types";
import { newReaderNotice, readLockfile, writeLockfile, writtenReader } from "../lock/io";
import type { Lockfile } from "../lock/types";
import { isMcpServer, isPlugin } from "../lock/types";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { own, setOwn } from "../lib/own";
import { bold, dim, elideMiddle, green, red, truncate, yellow, visibleControls } from "../lib/ui";
import { isPluginName } from "../report/subjects";
import { sandboxSetting } from "../plugins/measure";
import { askToStart } from "./launches";
import type { CommonOptions } from "./options";
import { adviseOn, releasesToLookUp } from "../advisories";
import { advisoryDetail, notCheckedLine, releaseSpec } from "../report/advisories";
import type { AdvisoryCheck } from "../report/types";


/**
 * What the surface being accepted can do, and what in it addresses the model.
 *
 * `init` prints this at the moment a surface is first approved and `check` prints it when
 * something arrives; between them sat the screen where a person actually says yes, which showed
 * neither. Accepting a tool that had just gained a `command` argument read "accepts input it did
 * not before" -- the same sentence as gaining an optional string -- and the signed record of that
 * approval said no more than the screen did.
 */
function describeSurface(subject: unknown, previous: unknown): string[] {
  if (typeof subject !== "object" || subject === null) return [];
  const entry = subject as NonNullable<Parameters<typeof surfaceText>[0]>;
  const lines: string[] = [];

  // Both of these coerce what they are given; see risk/untrusted in the engine.
  const capabilities = surfaceCapabilities(entry.tools);
  if (capabilities.length > 0) {
    const worst = capabilities.some((c) => c.severity === "critical" || c.severity === "high");
    const text = `  after accepting, this server can: ${capabilities.map((c) => c.kind).join(", ")}`;
    lines.push(worst ? yellow(text) : dim(text));
  }

  const had = new Set(
    (typeof previous === "object" && previous !== null
      ? surfaceText(previous as Parameters<typeof surfaceText>[0]).flatMap((piece) => steeringSignals(piece.text, piece.field))
      : []
    ).map((signal) => `${signal.field}\u0000${signal.kind}\u0000${signal.quote}`),
  );
  const steering = surfaceText(entry)
    .flatMap((piece) => steeringSignals(piece.text, piece.field))
    .filter((signal) => !had.has(`${signal.field}\u0000${signal.kind}\u0000${signal.quote}`));

  if (steering.length > 0) {
    lines.push(yellow(`  ${steering.length} new passage(s) here read as instructions to the model:`));
    const byField = new Map<string, string>();
    for (const signal of steering) if (!byField.has(signal.field)) byField.set(signal.field, signal.quote);
    for (const [field, quote] of [...byField].slice(0, 3)) {
      lines.push(dim(`      ${elideMiddle(field, 52)}: ${truncate(quote, 72)}`));
    }
  }
  return lines;
}

/**
 * For a plugin: the passages in its new or changed files that read as instructions to the model,
 * and what its pin does not cover. The lock holds hashes, so this is the one screen where the text
 * being approved is read at all.
 */
function describePlugin(name: string, committed: Lockfile, result: CaptureResult): string[] {
  const lines: string[] = [];
  const steering = pluginSteering(committed, result).find((entry) => entry.server === name)?.signals ?? [];
  if (steering.length > 0) {
    lines.push(yellow(`  ${steering.length} new passage(s) here read as instructions to the model:`));
    const byField = new Map<string, string>();
    for (const signal of steering) if (!byField.has(signal.field)) byField.set(signal.field, signal.quote);
    for (const [field, quote] of [...byField].slice(0, 3)) lines.push(dim(visibleControls(`      ${elideMiddle(field, 52)}: ${truncate(quote, 72)}`)));
  }
  for (const gap of result.pluginGaps[name] ?? []) lines.push(yellow(visibleControls(`  not covered: ${gap}`)));
  return lines;
}

/**
 * Tools read in a sandbox are kept only beside the plugin files they were read from.
 *
 * Once a plugin's new files are accepted, a server of it read again from them with the same surface
 * takes the new reading, which had no change to show. One whose tools were not read from them
 * (Docker was not running, the server did not start) has the old ones dropped, and so does one
 * whose new tools were not accepted; either is said, rather than the old tools kept as though they
 * described the new files. New tools accepted while the plugin's new files were not are put back as
 * they were, which is said too. How many entries this changed.
 */
function dropStaleMeasurements(committed: Lockfile, next: Lockfile, result: CaptureResult): number {
  let changed = 0;
  for (const [key, subject] of Object.entries(next.subjects)) {
    if (!isMcpServer(subject) || subject.sandbox === undefined) continue;
    const plugin = own(next.subjects, subject.source.plugin ?? "");
    if (isPlugin(plugin) && plugin.digest === subject.sandbox.files) continue;
    changed += 1;
    const fresh = own(result.lock.subjects, key);
    if (isPlugin(plugin) && isMcpServer(fresh) && fresh.sandbox?.files === plugin.digest && fresh.digest === subject.digest) {
      setOwn(next.subjects, key, fresh);
      continue;
    }
    const before = own(committed.subjects, key);
    if (isPlugin(plugin) && isMcpServer(before) && before.sandbox?.files === plugin.digest) {
      setOwn(next.subjects, key, before);
      process.stdout.write(`\n${yellow(visibleControls(`Kept the tools of ${key} as they were: the new ones were read from files of its plugin that were not accepted.`))}\n`);
      continue;
    }
    delete next.subjects[key];
    const state = result.pluginCodeServers.find((entry) => entry.server === key)?.sandbox;
    const why =
      state?.state === "measured"
        ? "the tools read from the accepted ones were not accepted. Run review again to read them"
        : `it could not be measured from the accepted ones${state?.reason !== undefined ? ` (${state.reason})` : ""}. Run review again where Docker runs to measure it`;
    process.stdout.write(
      `\n${yellow(visibleControls(`Dropped the tools of ${key} from the lock: they were read in a sandbox from files of its plugin that are no longer the ones pinned, and ${why}.`))}\n`,
    );
  }
  return changed;
}

/**
 * Under each server shown: the known advisories for the release that would be accepted, one line
 * each, with whether `check` fails on it; or that none is known; or why it was not looked up. The
 * screen where a person says yes is where an advisory for the new release matters most.
 */
function describeAdvisories(server: string, check: AdvisoryCheck, lookedUp: ReadonlyMap<string, string>): string[] {
  if (check.status !== "checked") return [];
  const found = check.found.filter((advisory) => advisory.server === server);
  if (found.length > 0) {
    return found.map((advisory) => {
      const verdict = advisory.fails ? red(` check fails on it (policy.advisories.failOn is ${check.failOn})`) : "";
      const mark = advisory.ignored !== undefined ? dim : advisory.severity === "critical" || advisory.severity === "high" ? red : yellow;
      // OSV's text and the lock's reasons: shown, not obeyed.
      return `  ${mark(`${advisory.severity} advisory`)} ${visibleControls(advisory.id)} for ${visibleControls(releaseSpec(advisory))}:${verdict} ${visibleControls(advisoryDetail(advisory))}  ${dim(visibleControls(advisory.url))}`;
    });
  }
  const release = lookedUp.get(server);
  if (release !== undefined) return [dim(visibleControls(`  no known advisories for ${release} (osv.dev)`))];
  const skipped = check.notLookedUp.find((entry) => entry.server === server);
  return skipped === undefined ? [] : [dim(visibleControls(`  advisories not looked up: ${skipped.reason}`))];
}

interface ReviewOptions extends CommonOptions {
  acceptAll: boolean;
}

function describe(change: Change): string {
  // Server text, so escaped: this is the screen a person accepts changes from.
  const head = `  ${change.severity === "high" ? red("●") : change.severity === "medium" ? yellow("●") : dim("●")} ${change.member && !change.summary.startsWith(change.member) ? `${bold(visibleControls(change.member))}: ` : ""}${visibleControls(change.summary)}  ${dim(change.kind)}`;
  if (change.kind !== "tool.description.changed" && change.kind !== "server.instructions.changed") return head;
  const before = typeof change.before === "string" ? `\n      ${red(`- ${truncate(change.before, 220)}`)}` : "";
  const after = typeof change.after === "string" ? `\n      ${green(`+ ${truncate(change.after, 220)}`)}` : "";
  return `${head}${before}${after}`;
}

export async function runReview(options: ReviewOptions): Promise<ExitCode> {
  const committed = await readLockfile(options.lockPath, { projectRoot: options.projectRoot });
  /*
   * Before anything starts. It used to be asked once every server had been started and compared,
   * so a run with no terminal had already run what it then refused to review.
   */
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!options.acceptAll && !interactive) {
    process.stderr.write(
      `${red("review needs a terminal.")} Nothing was started. Run it locally, or pass --accept-all to take every change without reading it.\n`,
    );
    return EXIT_INCOMPLETE;
  }
  let result: CaptureResult;
  try {
    result = await captureAll({
      projectRoot: options.projectRoot,
      configFiles: options.configFiles,
      timeoutMs: options.timeoutMs,
      policy: committed.policy,
      /*
       * What review writes is what gets committed. Without the previous lock, accepting a change
       * while a registry was unreachable would drop every artifact pin in the file -- and the next
       * run would re-pin whatever had been published since, with nothing to compare it against.
       */
      previous: committed,
      provenance: options.provenance,
      userConfigs: options.userConfigs,
      ...(options.container !== undefined ? { container: options.container } : {}),
      /*
       * A person is reading what changed, so a plugin's server whose definition changed upstream is
       * started here, once they agree to it below, where `check` would not start it, and its surface
       * is shown before it is accepted.
       */
      pluginServers: "all",
      // And one that runs its plugin's code, in a sandbox, when its plugin's files are not the ones its tools were read from.
      sandbox: sandboxSetting(options),
      // Only as the committed lock pins it, or once the person here agrees: a branch's config is the branch's.
      confirmLaunches: { lock: committed, confirm: askToStart({ command: "review", interactive, startServers: options.startServers === true, container: options.container === true }) },
    });
  } catch (error) {
    if (error instanceof LaunchesNotStarted) return EXIT_INCOMPLETE;
    throw error;
  }
  // As `init` and `check` say it, whatever there is to review: with `--container`, that a plugin's own servers started here all the same.
  for (const note of result.pluginNotes) process.stdout.write(`${dim(visibleControls(`note: ${note}`))}\n`);

  const changes = compareWithLock(committed, result);
  const unrecorded = unrecordedLaunch(committed, result);
  const unestablished = unrecordedProvenance(committed, result);
  if (changes.length === 0 && unrecorded.length === 0 && unestablished.length === 0) {
    process.stdout.write(`${green(`✓ nothing to review; ${options.lockPath} is up to date`)}\n`);
    return (unagreedFailures(committed, result).length > 0 && !options.allowUnreachable) || (result.partial.length > 0 && !options.allowPartial) ? EXIT_INCOMPLETE : EXIT_CLEAN;
  }

  const grouped = new Map<string, Change[]>();
  for (const change of changes) {
    const bucket = grouped.get(change.server) ?? [];
    bucket.push(change);
    grouped.set(change.server, bucket);
  }

  /*
   * Only the servers about to be shown: what would be accepted is what an advisory is about, and a
   * server with nothing to review is `check`'s to report. Never part of the exit code here.
   */
  const shown = new Set(grouped.keys());
  const advisories = await adviseOn(result, {
    policy: committed.policy?.advisories,
    off: options.advisories === false,
    only: shown,
    timeoutMs: options.timeoutMs,
    ...(options.advisoryFetch ? { fetch: options.advisoryFetch } : {}),
  });
  const lookedUp = new Map(releasesToLookUp(result, shown).releases.map((release) => [release.server, releaseSpec(release)]));
  if (advisories.status === "not-checked") process.stdout.write(`\n${yellow("advisories not checked:")} ${visibleControls(notCheckedLine(advisories))}\n`);
  else if (advisories.status === "off") process.stdout.write(`\n${dim(`Advisories were not looked up: ${advisories.reason ?? "turned off"}.`)}\n`);

  const next: Lockfile = { ...committed, subjects: { ...committed.subjects }, generatedBy: result.lock.generatedBy };
  const readline = options.acceptAll ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  let accepted = 0;
  let acceptedPlugins = 0;
  let declined = 0;
  let recorded = 0;
  let recordedArtifacts = 0;

  try {
    for (const [serverName, serverChanges] of grouped) {
      const now = own(result.lock.subjects, serverName);
      const context = isPlugin(now)
        ? describePlugin(serverName, committed, result)
        : [...describeSurface(now, own(committed.subjects, serverName)), ...describeAdvisories(serverName, advisories, lookedUp)];
      process.stdout.write(
        `\n${bold(visibleControls(serverName))}\n${serverChanges.map(describe).join("\n")}\n${context.length > 0 ? `${context.join("\n")}\n` : ""}`,
      );

      let take = options.acceptAll;
      if (readline) {
        const answer = (await readline.question(`\n  Accept these ${serverChanges.length} change(s) into the lock? [y/N] `)).trim().toLowerCase();
        take = answer === "y" || answer === "yes";
      }
      if (!take) {
        declined += 1;
        continue;
      }
      const unread = own(result.lock.subjects, serverName) === undefined ? own(result.unaudited, serverName) : undefined;
      /*
       * A pinned server that could not be read keeps its pin. There is no surface to put in its
       * place, and deleting it made the server new the next time it answered, so what it had
       * changed in the meantime was never shown as a change.
       */
      if (unread !== undefined && own(committed.subjects, serverName) !== undefined) {
        process.stdout.write(
          `  ${yellow("not accepted: it could not be read, so there is nothing to pin in place of what was approved, and the pin is kept. Review it where it answers, or pin again with `stanchit init --force`.")}\n`,
        );
        declined += 1;
        continue;
      }
      /*
       * Nothing to agree to: how the server is reached could not be read (WebSocket, no command, a
       * server named `__proto__`), and `check` never takes an agreement without a transport. Saying
       * "accepted" would be a promise the next run breaks.
       */
      if (unread !== undefined && !agreeable(unread)) {
        process.stdout.write(
          `  ${yellow(
            unread.plugin === undefined && isPluginName(serverName)
              ? "not accepted: where this plugin comes from could not be read, so there is nothing to agree to. Declare its marketplace, or remove it."
              : "not accepted: how this server is reached could not be read, so there is nothing to agree to. Fix or remove its definition.",
          )}\n`,
        );
        declined += 1;
        continue;
      }

      accepted += 1;
      if (isPluginName(serverName)) acceptedPlugins += 1;
      let fresh = own(result.lock.subjects, serverName);
      /*
       * A pin this run could not re-establish -- a registry that did not answer -- is kept. Taking
       * the fresh entry as it was deleted it: accepting an unrelated description change on a day
       * the registry was down dropped the artifact pin, and the next run pinned whatever had been
       * published since, with nothing to compare it against. A pin displaced by the configuration
       * is a change of its own, reported and accepted as one, so that case keeps no pin.
       */
      const held = own(committed.subjects, serverName);
      const pin = isMcpServer(held) ? held.provenance : undefined;
      const displaced = result.displaced.some((moved) => moved.server === serverName);
      if (isMcpServer(fresh) && fresh.provenance === undefined && pin !== undefined && result.unverified.includes(serverName) && !displaced) {
        fresh = { ...fresh, provenance: pin };
      }
      if (fresh) setOwn(next.subjects, serverName, fresh);
      else delete next.subjects[serverName];
      // Accepting a server that could not be audited agrees to leave it unaudited, as reached now.
      const unaudited = { ...next.unaudited };
      if (!fresh && unread !== undefined) setOwn(unaudited, serverName, unread);
      else delete unaudited[serverName];
      next.unaudited = Object.keys(unaudited).length > 0 ? unaudited : undefined;

      // A rename leaves the old key behind; accepting the rename retires it, unless that name is still configured.
      for (const change of serverChanges) {
        if (change.kind === "server.renamed" && typeof change.before === "string" && own(result.unaudited, change.before) === undefined) delete next.subjects[change.before];
      }
    }

    /*
     * Servers pinned before this tool recorded how they start, and with nothing else to review. What
     * would be recorded is shown and agreed to like a change, because it is what every later run
     * compares against: a NODE_OPTIONS that arrived before the upgrade would otherwise be adopted
     * without anybody reading it. Servers with changes of their own get it with those.
     */
    const pending = unrecorded.filter((name) => !grouped.has(name) && isMcpServer(own(next.subjects, name)) && isMcpServer(own(result.lock.subjects, name)));
    if (pending.length > 0) {
      process.stdout.write(`\n${bold(`${options.lockPath} predates recording how ${pending.length} server(s) start. This is what would be recorded:`)}\n`);
      for (const name of pending) {
        const read = own(result.lock.subjects, name);
        const lines = isMcpServer(read) && read.launch ? describeLaunch(read.launch) : [];
        process.stdout.write(`  ${bold(visibleControls(name))}\n${(lines.length > 0 ? lines : ["nothing beyond the pinned command"]).map((line) => `      ${dim(visibleControls(line))}`).join("\n")}\n`);
      }
      let take = options.acceptAll;
      if (readline) {
        const answer = (await readline.question(`\n  Record how these ${pending.length} server(s) start? [y/N] `)).trim().toLowerCase();
        take = answer === "y" || answer === "yes";
      }
      if (take) {
        for (const name of pending) {
          const held = own(next.subjects, name);
          const read = own(result.lock.subjects, name);
          if (isMcpServer(held) && isMcpServer(read)) setOwn(next.subjects, name, { ...held, launch: read.launch });
        }
        recorded = pending.length;
      } else {
        process.stdout.write(`  ${yellow("not recorded; `check` will keep saying these are not compared.")}\n`);
      }
    }

    /*
     * Servers whose pin records no artifact while this run established one, with nothing else to
     * review (`unrecordedProvenance`). Shown and agreed to like a change, for the same reason: what
     * is recorded is what every later run compares against, and the lock may be without it because
     * somebody took it out. Servers with changes of their own get it with those.
     */
    const artifacts = unestablished.filter((name) => !grouped.has(name) && isMcpServer(own(next.subjects, name)) && isMcpServer(own(result.lock.subjects, name)));
    if (artifacts.length > 0) {
      process.stdout.write(`\n${bold(`${options.lockPath} records no artifact for ${artifacts.length} server(s) whose artifact this run established. This is what would be recorded:`)}\n`);
      for (const name of artifacts) {
        const read = own(result.lock.subjects, name);
        const line = isMcpServer(read) && read.provenance ? describeProvenance(read.provenance) : "";
        process.stdout.write(`  ${bold(visibleControls(name))}\n      ${dim(visibleControls(line))}\n`);
      }
      let take = options.acceptAll;
      if (readline) {
        const answer = (await readline.question(`\n  Record what these ${artifacts.length} server(s) run? [y/N] `)).trim().toLowerCase();
        take = answer === "y" || answer === "yes";
      }
      if (take) {
        for (const name of artifacts) {
          const held = own(next.subjects, name);
          const read = own(result.lock.subjects, name);
          if (isMcpServer(held) && isMcpServer(read)) setOwn(next.subjects, name, { ...held, provenance: read.provenance });
        }
        recordedArtifacts = artifacts.length;
      } else {
        process.stdout.write(`  ${yellow("not recorded; `check` will keep saying what runs behind these is not compared.")}\n`);
      }
    }
  } finally {
    readline?.close();
  }

  const dropped = dropStaleMeasurements(committed, next, result);

  if (accepted > 0 || recorded > 0 || recordedArtifacts > 0 || dropped > 0) {
    const before = await writtenReader(options.lockPath);
    await writeLockfile(options.lockPath, next);
    const notice = newReaderNotice(before, next.subjects, next.unaudited);
    if (notice !== undefined) process.stdout.write(`\n${yellow(notice)}\n`);
    const what = acceptedPlugins === 0 ? `${accepted} server(s)` : acceptedPlugins === accepted ? `${accepted} plugin(s)` : `${accepted - acceptedPlugins} server(s) and ${acceptedPlugins} plugin(s)`;
    if (accepted > 0) process.stdout.write(`\n${green(`✓ accepted ${what} into ${options.lockPath}`)}\n`);
    if (recorded > 0) process.stdout.write(`${green(`✓ recorded how ${recorded} server(s) start in ${options.lockPath}`)}\n`);
    if (recordedArtifacts > 0) process.stdout.write(`${green(`✓ recorded what ${recordedArtifacts} server(s) run in ${options.lockPath}`)}\n`);
  }
  if (declined > 0) process.stdout.write(`${yellow(`${declined} server(s) left unaccepted; \`check\` will still fail on them.`)}\n`);

  // Against the lock as written now: a server accepted here is agreed to, as `check` will read it.
  if (unagreedFailures(next, result).length > 0 && !options.allowUnreachable) return EXIT_INCOMPLETE;
  if (result.partial.length > 0 && !options.allowPartial) return EXIT_INCOMPLETE;
  return declined > 0 ? EXIT_DRIFT : EXIT_CLEAN;
}
