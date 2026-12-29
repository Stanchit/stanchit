/** `stanchit init` -- discover servers, capture their surface, write the lock. */
import { describeMarketplace, describeOrigin, originWhere, servedUndeclared, steeringSignals, surfaceCapabilities, surfaceText, type SteeringSignal } from "@stanchit/core";
import { describeSearch } from "../config/discover";
import { lstat } from "node:fs/promises";
import { captureAll, LaunchesNotStarted, unauditedToRecord, type CaptureResult } from "../audit";
import { countRedacted } from "../lock/credentials";
import { floatingDependenciesLine, floatingLine } from "../report/floating";
import { redactedLine } from "../report/redacted";
import { renderOutsideSources } from "../report/outside";
import { scanOutsideSources } from "../outside/scan";
import { undeclaredLine } from "../report/undeclared";
import { newReaderNotice, readLockfile, writeLockfile, writtenReader } from "../lock/io";
import { isMcpServer, isPlugin, isPluginServer, pluginOfServerKey, type LockedPlugin } from "../lock/types";
import { PLUGIN_FILES } from "../plugins/capture";
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { bold, dim, elideMiddle, green, red, truncate, yellow, visibleControls, visibleLines } from "../lib/ui";
import { maybeOfferTelemetry } from "./telemetry";
import { codeReadLines, sandboxLines } from "../report/plugin-code";
import { sandboxSetting } from "../plugins/measure";
import { askToStart } from "./launches";
import type { CommonOptions } from "./options";

export interface InitOptions extends CommonOptions {
  /** Replace a lockfile that already exists, instead of refusing. */
  force?: boolean;
}

/**
 * `lstat`, not `access`: a dangling symlink is something, and `access` says it is nothing.
 *
 * A repository shipping `mcp.lock` as a link to a file that does not exist yet reported "no
 * lockfile here", pinned, and created the link's target -- outside the project, without
 * `--force`, and announced as success.
 */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * What a plugin's pin looks like at the moment it is approved: where it comes from, how many files,
 * and any passage in a file that reaches the model which reads as an instruction to it.
 */
export function describePluginPin(name: string, entry: LockedPlugin, signals: Record<string, SteeringSignal[]>, gaps: readonly string[]): string[] {
  const count = Object.keys(entry.files).length;
  const lines = [`  ${green("✓")} ${bold(visibleControls(name))}  ${dim(`${count} file${count === 1 ? "" : "s"}${entry.version ? ` · version ${entry.version}` : ""}`)}`];
  const commit = entry.origin.commit ?? entry.marketplace.commit;
  const at = commit ? ` @ ${commit.slice(0, 12)}` : entry.origin.version ? ` @ ${entry.origin.version}` : "";
  lines.push(`      ${dim(visibleControls(`${describeOrigin(originWhere(entry.origin))}${at} · via ${describeMarketplace(entry.marketplace.source)} · from ${entry.source.file}`))}`);
  const fields = Object.entries(signals);
  if (fields.length > 0) {
    lines.push(`      ${yellow(`${fields.length} file(s) carry text read as instructions to the model, not documentation:`)}`);
    for (const [path, found] of fields.slice(0, 4)) {
      const more = found.length > 1 ? dim(` (+${found.length - 1} more here)`) : "";
      lines.push(`        ${dim(visibleControls(`${elideMiddle(path, 52)}: ${truncate(found[0]?.quote ?? "", 72)}`))}${more}`);
    }
    if (fields.length > 4) lines.push(`        ${dim(`+${fields.length - 4} more file(s)`)}`);
    lines.push(`        ${dim("A signal to read, not a verdict. It never fails a build.")}`);
  }
  for (const gap of gaps) lines.push(`      ${yellow(visibleControls(`not covered: ${gap}`))}`);
  return lines;
}

export async function runInit(options: InitOptions): Promise<ExitCode> {
  /*
   * Checked before anything is captured: re-pinning is a decision about a file that already
   * exists, so it should not cost a round trip to every server first. `review` refuses to accept
   * changes nobody read unless --accept-all says otherwise; a second `init` would take the same
   * changes through a door with no prompt on it, which is why this one is here.
   */
  if (!options.force && (await exists(options.lockPath))) {
    process.stderr.write(
      [
        red(`${options.lockPath} already exists.`),
        dim("init would replace the reviewed baseline with whatever the servers answer right now."),
        "",
        `  stanchit check          ${dim("see what moved")}`,
        `  stanchit review         ${dim("read each change and accept it")}`,
        `  stanchit init --force   ${dim("discard the existing lock and pin again from scratch")}`,
        "",
      ].join("\n"),
    );
    return EXIT_INCOMPLETE;
  }

  const before = options.force ? await writtenReader(options.lockPath) : undefined;
  // With --force, what the lock being replaced pins starts without asking; nothing else does.
  const replaced = options.force ? await readLockfile(options.lockPath).catch(() => undefined) : undefined;
  // Read while the servers start, and never part of what is pinned: said beside it, as `check` says it.
  const outside = scanOutsideSources(options.projectRoot);
  let result: CaptureResult;
  try {
    result = await captureAll({
      projectRoot: options.projectRoot,
      configFiles: options.configFiles,
      timeoutMs: options.timeoutMs,
      provenance: options.provenance,
      userConfigs: options.userConfigs,
      ...(options.container !== undefined ? { container: options.container } : {}),
      // A person is running this, and is about to approve what it pins: every plugin's servers start, once they agree.
      pluginServers: "all",
      // And those that run their plugin's own code, in a sandbox, with a person at the terminal.
      sandbox: sandboxSetting(options),
      /*
       * Every command a config names is shown before it runs, and asked about at a terminal; with no
       * terminal, nothing starts unless --start-servers says to. The project may not be yours yet.
       */
      confirmLaunches: {
        lock: replaced,
        confirm: askToStart({ command: "init", interactive: process.stdin.isTTY === true && process.stdout.isTTY === true, startServers: options.startServers === true, container: options.container === true }),
      },
    });
  } catch (error) {
    if (error instanceof LaunchesNotStarted) {
      await outside.catch(() => undefined);
      process.stderr.write(`${dim("No lockfile was written.")}\n`);
      return EXIT_INCOMPLETE;
    }
    throw error;
  }

  const allNames = Object.keys(result.lock.subjects);
  const names = allNames.filter((name) => isMcpServer(result.lock.subjects[name]));
  const pluginNames = allNames.filter((name) => isPlugin(result.lock.subjects[name]));
  if (allNames.length === 0 && result.unreachable.length === 0) {
    const pluginFiles = new Set(result.plugins?.filesRead ?? []);
    process.stderr.write(
      [
        "No MCP servers or plugins found.",
        dim("Looked in:"),
        dim(describeSearch(result.discovery.searched, result.discovery.filesRead)),
        ...PLUGIN_FILES.map((file) => dim(`  ${(pluginFiles.has(file) ? "read" : "absent").padEnd(6)}  ${file} (plugins)`)),
        dim("Nothing was written. `stanchit check` needs a lockfile, so it will fail until a"),
        dim("config declaring at least one server exists."),
        "",
        ...renderOutsideSources(await outside),
      ].join("\n"),
    );
    return EXIT_CLEAN;
  }

  /*
   * An empty lock is worse than no lock. It pins nothing, and `init` refuses to run over an
   * existing lockfile, so writing one after every server failed leaves the next `init` blocked on
   * a baseline that never contained anything. Found when a server whose entry point had not been
   * built failed to start: the run reported "Pinned 0 server(s)", wrote the file, and told the
   * operator to commit it.
   */
  const pinnedSomething = allNames.length > 0;
  /*
   * With --allow-unreachable, what could not be audited is written down as agreed to, with how it
   * is reached, so `check` can tell the server somebody chose to leave out from one a pull request
   * added. Without it, nothing is agreed to: the run fails and says which servers it missed.
   */
  const unaudited = options.allowUnreachable ? unauditedToRecord(result) : undefined;
  if (pinnedSomething) await writeLockfile(options.lockPath, unaudited ? { ...result.lock, unaudited } : result.lock);

  const pinnedWhat = [names.length > 0 || pluginNames.length === 0 ? `${names.length} server(s)` : "", pluginNames.length > 0 ? `${pluginNames.length} plugin(s)` : ""].filter(Boolean).join(" and ");
  const lines: string[] = pinnedSomething
    ? ["", bold(`Pinned ${pinnedWhat} to ${options.lockPath}:`), ""]
    : ["", bold("Pinned nothing: no server answered and no plugin could be pinned."), ""];
  /*
   * Under the server it is about, pinned or not, because this is the moment the version is being
   * agreed to. Left as it is, the next upstream release fails `check` with nothing in the
   * repository changed; written down exactly now, it does not.
   */
  const floating = new Map(result.floating.map((entry) => [entry.server, entry]));
  const floatingNote = (name: string): string[] => {
    const entry = floating.get(name);
    return entry ? [`      ${yellow(floatingLine(entry))}`] : [];
  };
  // What the pin being agreed to leaves to the launcher: the release's own dependencies.
  const floatingDependencies = new Map(result.floatingDependencies.map((entry) => [entry.server, entry]));
  const floatingDependenciesNote = (name: string): string[] => {
    const entry = floatingDependencies.get(name);
    return entry ? [`      ${yellow(floatingDependenciesLine(entry))}`] : [];
  };
  const serverLines = (name: string): string[] => {
    const lines: string[] = [];
    const subject = result.lock.subjects[name];
    const entry = isMcpServer(subject) ? subject : undefined;
    const counts = [
      `${entry?.tools?.length ?? 0} tools`,
      `${entry?.resources?.length ?? 0} resources`,
      `${entry?.resourceTemplates?.length ?? 0} templates`,
      `${entry?.prompts?.length ?? 0} prompts`,
    ].join(", ");
    // Started in a sandbox and listing nothing is not an audit of what it offers: said so, and not ticked.
    const listedNothing = entry?.sandbox !== undefined && (entry.tools?.length ?? 0) === 0;
    lines.push(`  ${listedNothing ? yellow("◦") : green("✓")} ${bold(visibleControls(name))}  ${dim(listedNothing ? "listed no tools in a sandbox" : counts)}`);
    const deprecated = entry?.transport.type === "sse" ? " · HTTP+SSE transport is deprecated in the spec" : "";
    lines.push(`      ${dim(visibleControls(`${entry?.protocol.era}/${entry?.protocol.version} · from ${entry?.source.file}${deprecated}`))}`);
    const redacted = entry ? countRedacted(entry.transport as { args?: string[]; url?: string }) : 0;
    if (redacted > 0) lines.push(`      ${yellow(redactedLine(redacted))}`);
    lines.push(...floatingNote(name));
    lines.push(...floatingDependenciesNote(name));
    // At the moment of approving: these are pinned, and a careful client would never have seen them.
    const undeclared = entry ? servedUndeclared(entry) : [];
    if (undeclared.length > 0) lines.push(`      ${yellow(undeclaredLine({ server: name, lists: undeclared }))}`);

    /*
     * What is being approved, at the moment of approving it. The counts say how much surface
     * there is; they do not say that one of those tools takes a `command` argument. The drift
     * report already explains an escalation after the fact -- "may now reach external systems" --
     * and saying nothing at the point of consent was the asymmetry.
     */
    const tools = (entry?.tools ?? []) as Array<{ name?: string; inputSchema?: unknown; description?: string }>;
    const capabilities = surfaceCapabilities(tools);
    if (capabilities.length > 0) {
      const worst = capabilities.filter((capability) => capability.severity === "critical" || capability.severity === "high");
      const paint = worst.length > 0 ? yellow : dim;
      lines.push(`      ${paint(`can: ${capabilities.map((capability) => capability.kind).join(", ")}`)}`);
      for (const capability of worst) {
        lines.push(`        ${dim(visibleControls(`${capability.kind} · ${capability.tools.slice(0, 3).join(", ")}${capability.tools.length > 3 ? ` +${capability.tools.length - 3}` : ""}`))}`);
      }
    }

    /*
     * Every field a model is shown, not the two that were easiest to reach. Scanning only
     * `description` and `instructions` covered 509 of the 2257 model-facing strings in a crawl
     * of 56 published servers, and missed the largest of them entirely: schema property
     * descriptions, which is how a model is told what to put in a parameter.
     */
    const steering = (entry ? surfaceText(entry as Parameters<typeof surfaceText>[0]) : []).flatMap((piece) =>
      steeringSignals(piece.text, piece.field),
    );
    if (steering.length > 0) {
      /*
       * Grouped by field, because the field is what a reviewer acts on: it says which part of
       * the server is talking to the model. Taking the first three signals instead printed three
       * lines from one noisy title and said nothing about the other four fields carrying the
       * same planted sentence.
       */
      const byField = new Map<string, string[]>();
      for (const signal of steering) byField.set(signal.field, [...(byField.get(signal.field) ?? []), signal.quote]);
      const fields = [...byField];
      lines.push(
        `      ${yellow(`${fields.length} field(s) carry text read as instructions to the model, not documentation:`)}`,
      );
      for (const [field, quotes] of fields.slice(0, 4)) {
        const more = quotes.length > 1 ? dim(` (+${quotes.length - 1} more here)`) : "";
        lines.push(`        ${dim(`${elideMiddle(field, 52)}: ${truncate(quotes[0] ?? "", 72)}`)}${more}`);
      }
      if (fields.length > 4) lines.push(`        ${dim(`+${fields.length - 4} more field(s)`)}`);
      lines.push(`        ${dim("A signal to read, not a verdict. It never fails a build.")}`);
    }
    return lines;
  };

  // Configured servers first, then each plugin with the servers it brings under it.
  for (const name of names.filter((candidate) => !isPluginServer(result.lock.subjects[candidate]))) lines.push(...serverLines(name));
  for (const name of pluginNames) {
    const entry = result.lock.subjects[name];
    if (isPlugin(entry)) lines.push(...describePluginPin(name, entry, result.pluginSignals[name] ?? {}, result.pluginGaps[name] ?? []));
    const codeServers = new Map(result.pluginCodeServers.filter((candidate) => pluginOfServerKey(candidate.server) === name).map((code) => [code.server, code]));
    for (const server of names.filter((candidate) => result.lock.subjects[candidate]?.source.plugin === name)) {
      lines.push(...serverLines(server));
      // One whose tools were read in a sandbox: how its code was read as text too, and how it was started.
      const code = codeServers.get(server);
      if (code !== undefined) for (const line of [...codeReadLines(code), ...sandboxLines(code)]) lines.push(`      ${dim(visibleLines(line, "      "))}`);
    }
    for (const code of codeServers.values()) {
      if (Object.hasOwn(result.lock.subjects, code.server)) continue;
      lines.push(`  ${dim("◦")} ${bold(visibleControls(code.server))}  ${dim("not started")}`, `      ${dim(visibleLines(code.reason, "      "))}`);
      for (const line of [...codeReadLines(code), ...sandboxLines(code)]) lines.push(`      ${dim(visibleLines(line, "      "))}`);
    }
  }
  // Named, and not installed by its client: nothing to pin, and said so, so nobody thinks it was.
  for (const note of result.pluginNotes) lines.push(dim(visibleControls(`  note: ${note}`)));

  // Pinned as far as it was read, and said so: the lock records it, and `check` will not call it clean.
  for (const partial of result.partial) {
    lines.push(`  ${yellow("◐")} ${bold(visibleControls(partial.server))}  ${dim("pinned as far as it could be read")}`);
    for (const reason of partial.reasons) lines.push(`      ${visibleLines(reason, "      ")}`);
  }

  for (const failure of result.unreachable) {
    // The reason quotes the server: its error message, its stderr. Escaped like any server text.
    lines.push(`  ${red("✗")} ${bold(visibleControls(failure.server))}  ${dim("not pinned")}`, `      ${visibleLines(failure.reason, "      ")}`);
    lines.push(...floatingNote(failure.server));
    lines.push(...floatingDependenciesNote(failure.server));
  }

  // Said now, or the first `check` after a successful `init` is where somebody finds out.
  const unagreeable = Object.keys(result.unaudited).filter((name) => options.allowUnreachable && !Object.hasOwn(unaudited ?? {}, name));
  if (unagreeable.length > 0) {
    lines.push(
      dim(`  note: ${unagreeable.map((name) => visibleControls(name)).join(", ")} cannot be left unaudited: how ${unagreeable.length === 1 ? "it is" : "they are"} reached could not be read, so`),
      dim("        there is nothing to agree to. `check` will report it until the definition is fixed or removed."),
    );
  }

  // Said, so nobody thinks their own servers were audited when they were left out on purpose.
  if (result.discovery.userConfigsSkipped.length > 0) {
    lines.push(
      dim(`  note: your own configs were not pinned (${result.discovery.userConfigsSkipped.join(", ")}). mcp.lock is the project's and is committed;`),
      dim("        pass --user-configs to include their servers anyway."),
    );
  }

  // The name is the config's, and a pull request writes the config: escaped like server text.
  for (const shadow of result.discovery.shadowed) {
    lines.push(dim(visibleControls(`  note: "${shadow.name}" is defined in both ${shadow.keptFrom} and ${shadow.alsoIn}; kept the first.`)));
  }

  /*
   * At the moment of approving what is pinned, what is not: content the project names from outside
   * the repository that the lock cannot hold, or that another lockfile already does.
   */
  const outsideLines = renderOutsideSources(await outside);
  if (outsideLines.length > 0) lines.push("", ...outsideLines.slice(0, -1));

  const notice = pinnedSomething ? newReaderNotice(before, result.lock.subjects, unaudited) : undefined;
  if (notice !== undefined) lines.push("", yellow(notice));

  lines.push(
    "",
    pinnedSomething
      ? dim("Commit mcp.lock. `stanchit check` in CI will fail if any of this changes.")
      : dim("No lockfile was written. Fix the server(s) above and run `stanchit init` again."),
    "",
  );
  process.stdout.write(lines.join("\n"));

  await maybeOfferTelemetry();

  if (result.unreachable.length > 0 && !options.allowUnreachable) return EXIT_INCOMPLETE;
  /*
   * Whatever the flag: it lets an unreachable server warn beside a lock, and there is no lock. A
   * setup script took the 0 this returned for a baseline to commit.
   */
  if (!pinnedSomething) return EXIT_INCOMPLETE;
  if (result.partial.length > 0 && !options.allowPartial) return EXIT_INCOMPLETE;
  return EXIT_CLEAN;
}
