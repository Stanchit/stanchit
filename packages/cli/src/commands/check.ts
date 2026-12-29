/** `stanchit check` -- re-capture, diff against the lock, fail on drift. */
import { lockLinesOf, renderCodeQualityReport } from "../report/code-quality";
import { renderJunitReport } from "../report/junit";
import { capabilityViolations, newSteering } from "@stanchit/core";
import { dim, visibleControls, yellow } from "../lib/ui";
import { agreedFailure, captureAll, compareWithLock, pluginSteering, unrecordedLaunch, unrecordedProvenance } from "../audit";
import { scanInstructionFiles } from "../instructions/scan";
import { scanOutsideSources } from "../outside/scan";
import { mcpServers, plugins } from "../lock/types";
import { MAX_LOCK_BYTES, readLockfile } from "../lock/io";
import { readProjectFile } from "../lock/files";
import { resolveExitCode, type ExitCode } from "../lib/exit";
import { renderHumanReport } from "../report/human";
import { redactedNotes } from "../report/redacted";
import { renderJsonReport } from "../report/json";
import { renderSarifReport, sarifUri } from "../report/sarif";
import { renderMarkdownReport, renderResolvedReport } from "../report/markdown";
import { forbiddenHint, targetLabel, targetFromEnvironment, upsertComment } from "../report/comment";
import type { AuditReport } from "../report/types";
import { undeclaredServers } from "../report/undeclared";
import { reportIfChanged } from "../telemetry";
import type { CommonOptions } from "./options";
import { adviseOn } from "../advisories";
import { failingAdvisories, notCheckedLine } from "../report/advisories";

export async function buildReport(options: CommonOptions): Promise<{ report: AuditReport; exitCode: ExitCode }> {
  const committed = await readLockfile(options.lockPath, { projectRoot: options.projectRoot });

  // Read while the servers start; it never waits on them, nor they on it.
  const instructions = scanInstructionFiles(options.projectRoot);
  const outside = scanOutsideSources(options.projectRoot);
  const result = await captureAll({
    projectRoot: options.projectRoot,
    configFiles: options.configFiles,
    timeoutMs: options.timeoutMs,
    // The committed policy governs the check, so every consumer of the repo audits identically.
    policy: committed.policy,
    previous: committed,
    // A pin of a CRLF checkout's bytes, from before text was hashed with LF, still matches here.
    keepBytePins: true,
    provenance: options.provenance,
    userConfigs: options.userConfigs,
    ...(options.container !== undefined ? { container: options.container } : {}),
  });
  // On stderr, so it reaches a person without touching a --format json or sarif report on stdout.
  for (const note of redactedNotes(result.lock)) process.stderr.write(`${yellow("note:")} ${note}\n`);
  // A plugin named with a source its client does not install: nothing pinned, nothing to fail on, and said.
  for (const note of result.pluginNotes) process.stderr.write(`${yellow("note:")} ${visibleControls(note)}\n`);
  const unrecorded = unrecordedLaunch(committed, result);
  if (unrecorded.length > 0) process.stderr.write(`${yellow("note:")} ${unrecordedLine(unrecorded)}\n`);
  const unestablished = unrecordedProvenance(committed, result);
  if (unestablished.length > 0) process.stderr.write(`${yellow("note:")} ${unrecordedArtifactLine(unestablished)}\n`);

  /*
   * Known advisories for the releases this run read, judged by the committed policy. A lookup that
   * does not finish is said and fails nothing, whatever `failOn` asks: osv.dev being down, or out of
   * reach, says nothing about the servers. Said on stderr for a report on stdout that is not the
   * readable one, which says it itself.
   */
  const advisories = await adviseOn(result, {
    policy: committed.policy?.advisories,
    off: options.advisories === false,
    timeoutMs: options.timeoutMs,
    ...(options.advisoryFetch ? { fetch: options.advisoryFetch } : {}),
  });
  if (advisories.status === "not-checked" && options.format !== "human") process.stderr.write(`${yellow("advisories not checked:")} ${notCheckedLine(advisories)}\n`);

  const changes = compareWithLock(committed, result);
  const allowUnreachable = options.allowUnreachable || committed.policy?.allowUnreachable === true;
  const allowPartial = options.allowPartial === true || committed.policy?.allowPartial === true;
  /*
   * Each failure the lock agrees to leave unaudited, as it is reached now, is marked so. Still
   * reported, since it was not audited, and no longer an unfinished audit: the agreement is enough on
   * its own. `--allow-unreachable` still waves every failure through, agreed to or not.
   */
  const unreachable = result.unreachable.map((failure) => (agreedFailure(committed, result, failure) ? { ...failure, agreed: true as const } : failure));

  const report: AuditReport = {
    changes,
    /*
     * Reported, never gated. The exit code below is computed from drift and unreachable servers
     * exactly as before: a pattern that fires on "before using this tool, call authenticate
     * first" must not be able to fail somebody's build.
     */
    steering: [...newSteering(committed, result.lock), ...pluginSteering(committed, result)].sort((a, b) => a.server.localeCompare(b.server)),
    /*
     * Against the freshly read surface, not the diff. A rule saying nothing here may execute
     * processes has to fail on the day it is added, not on the next day a server happens to move.
     */
    violations: capabilityViolations(result.lock, committed.policy?.deniedCapabilities),
    unreachable,
    advisories,
    // Reported beside the verdict and never part of it; see `AuditReport.unverified`.
    unverified: result.unverified,
    unverifiedReasons: result.unverifiedReasons,
    // Advice beside the verdict, like `unverified`: why the drift keeps coming, not more of it.
    floating: result.floating,
    // Beside the verdict too: what the pin leaves to the launcher, the same on every run until the release changes.
    floatingDependencies: result.floatingDependencies,
    /*
     * Beside the verdict, like `steering`, and never part of it: the same scan over the skill and
     * instruction files committed here, which are not pinned. Nothing below reads it.
     */
    instructionFiles: await instructions,
    /*
     * Beside the verdict too: what the project names from outside the repository that the lock
     * does not pin, because it cannot (a name, a URL) or because another lockfile already does.
     */
    outsideSources: await outside,
    partial: result.partial,
    // Beside the verdict: what they serve is pinned and compared, so a change to it is drift already.
    undeclared: undeclaredServers(result.lock),
    serversChecked: mcpServers(result.lock).length,
    pluginsChecked: plugins(result.lock).length,
    // What each plugin's pin leaves out: beside the verdict, like `unverified`.
    pluginGaps: result.pluginGaps,
    // A plugin's servers that run its own code, which its files pin: information, never the verdict.
    pluginCodeServers: result.pluginCodeServers,
    servers: [...new Set([...Object.keys(result.lock.subjects), ...result.unreachable.map((failure) => failure.server)])],
    lockPath: options.lockPath,
    projectRoot: options.projectRoot,
  };

  return {
    report,
    exitCode: resolveExitCode({
      /*
       * A forbidden capability fails the build like drift does. It is not drift -- nothing moved
       * -- but the surface is not one the project permits, and `review --accept-all` must not be
       * able to make it pass: policy is the thing acceptance cannot overrule. An advisory at or
       * above `policy.advisories.failOn` is the same kind of rule, about the release that runs.
       */
      driftCount: changes.length + (report.violations?.length ?? 0) + failingAdvisories(advisories).length,
      /*
       * A surface only partly read is neither drift nor clean: the audit did not finish, which is
       * what an unreachable server already means, for the same reason.
       */
      incompleteCount: (allowUnreachable ? 0 : unreachable.filter((failure) => failure.agreed !== true).length) + (allowPartial ? 0 : result.partial.length),
    }),
  };
}

/**
 * The notice for servers pinned before `launch` existed. Names escaped: they are the config's, so a
 * pull request's.
 */
export function unrecordedLine(names: string[]): string {
  const listed = `${names.slice(0, 5).map((name) => visibleControls(name)).join(", ")}${names.length > 5 ? ` +${names.length - 5}` : ""}`;
  return (
    `mcp.lock predates pinning how ${names.length} server(s) start (${listed}): the environment that decides what code loads, ` +
    `the launcher's config in the project and preloaded files are not compared for them yet. Run \`stanchit review\` to record them.`
  );
}

/**
 * The notice for servers whose pin records no artifact this run established. Names escaped, as
 * above. Said beside the verdict, never part of it: see `unrecordedProvenance`.
 */
export function unrecordedArtifactLine(names: string[]): string {
  const listed = `${names.slice(0, 5).map((name) => visibleControls(name)).join(", ")}${names.length > 5 ? ` +${names.length - 5}` : ""}`;
  return (
    `mcp.lock records no artifact for ${names.length} server(s) this run established one for (${listed}): the package, image or file behind them ` +
    `is not compared, so a different one would pass. Run \`stanchit review\` to record what they run.`
  );
}

export async function runCheck(options: CommonOptions): Promise<ExitCode> {
  const { report, exitCode } = await buildReport(options);

  if (options.format === "json") process.stdout.write(renderJsonReport(report, exitCode));
  else if (options.format === "sarif") process.stdout.write(renderSarifReport(report, { steering: options.sarifSteering }));
  else if (options.format === "junit") process.stdout.write(renderJunitReport(report, sarifUri(report)));
  else if (options.format === "code-quality") {
    // The committed lock's own lines, so each finding points at its server's entry.
    const read = await readProjectFile(options.lockPath, options.projectRoot, MAX_LOCK_BYTES);
    const text = typeof read === "string" ? read : "";
    process.stdout.write(renderCodeQualityReport({ ...report, lockLines: lockLinesOf(text, report.servers ?? []) }));
  } else process.stdout.write(renderHumanReport(report));

  // Opt-in, and only when the picture has changed since the last delivered report.
  await reportIfChanged(report, report.changes);

  if (options.comment) await postComment(report);
  return exitCode;
}


/**
 * The findings, onto the pull request being reviewed.
 *
 * Never fatal. A comment that could not be posted is worth saying out loud and is not worth
 * failing a build over: the verdict is the exit code, and a fork's read-only `GITHUB_TOKEN` is
 * the common reason this cannot write, which is a repository setting and not a finding.
 */
export async function postComment(report: AuditReport): Promise<void> {
  const target = targetFromEnvironment();
  if (!target) {
    process.stderr.write(`${dim("--comment: not a pull request build, or no token that can comment on it (see the README), so there is nowhere to comment.")}\n`);
    return;
  }

  // Clean: nothing new is posted, and a comment an earlier run left is marked resolved.
  const body = renderMarkdownReport(report);

  try {
    const outcome = await upsertComment(target, body ?? renderResolvedReport(report), { create: body !== null });
    if (outcome === "none") return;
    if (outcome === "forbidden") {
      process.stderr.write(`${yellow("--comment:")} ${forbiddenHint(target)}\n`);
      return;
    }
    process.stderr.write(`${dim(`--comment: ${outcome} the comment on ${targetLabel(target)}.`)}\n`);
  } catch (error) {
    process.stderr.write(`${yellow("--comment:")} ${(error as Error).message}\n`);
  }
}
