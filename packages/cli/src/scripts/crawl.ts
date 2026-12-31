/**
 * `pnpm crawl` -- measure how often public MCP servers actually change.
 *
 * Deliberately not a `stanchit` subcommand. The shipped CLI is init / check / review, and this
 * is research infrastructure for answering whether the category is real, not a feature anyone
 * installs.
 *
 * `--finish` reads nothing: it records the run whose process died before it could, from what that
 * run had saved. See ../crawl/progress.ts.
 */
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CrawlResult } from "../crawl/run";
import { crawl, finishCrawl } from "../crawl/run";
import { ProgressError } from "../crawl/progress";
import { fetchCorpus } from "../crawl/registry";
import { renderMarkdown, summarize } from "../crawl/report";
import { bold, dim, green, red, yellow } from "../lib/ui";

const { values } = parseArgs({
  options: {
    state: { type: "string", default: "crawl-state" },
    limit: { type: "string" },
    timeout: { type: "string", default: "20000" },
    concurrency: { type: "string", default: "8" },
    delay: { type: "string", default: "50" },
    "host-delay": { type: "string", default: "1000" },
    "include-stdio": { type: "boolean", default: false },
    "sandbox-image": { type: "string" },
    report: { type: "string" },
    "state-commit": { type: "string" },
    "deadline-minutes": { type: "string" },
    finish: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});

// Counted from here, so the registry walk comes out of it too.
const startedAt = Date.now();
const stateDir = resolve(values.state);
const deadlineMinutes = values["deadline-minutes"] === undefined ? undefined : Number(values["deadline-minutes"]);
if (deadlineMinutes !== undefined && !(deadlineMinutes > 0)) {
  process.stderr.write("--deadline-minutes takes a number of minutes above 0\n");
  process.exit(2);
}
const limit = values.limit === undefined ? undefined : Number.parseInt(values.limit, 10);
// The commit the state was checked out at, which the change record names as the last run's. Blank on a branch's first run.
const stateCommit = values["state-commit"] === undefined || values["state-commit"] === "" ? undefined : values["state-commit"];
if (stateCommit !== undefined && !/^[0-9a-f]{40}$/.test(stateCommit)) {
  process.stderr.write("--state-commit takes a full commit id\n");
  process.exit(2);
}

/** Reads the registry and every server in it, and records the run. */
async function run(): Promise<CrawlResult> {
  if (!values.quiet) process.stderr.write(`${dim("fetching the registry (100k+ current entries; this takes a few minutes unless --limit is set)…")}\n`);
  const corpus = await fetchCorpus({
    limit,
    onPage: values.quiet
      ? undefined
      : ({ pages, entries, targets }) => process.stderr.write(`\r${dim(`  page ${pages} · ${entries} entries scanned · ${targets} target(s)`)}   `),
    // Always printed, quiet or not: a run that needed retries should say so in its log.
    onRetry: ({ page, attempt, of, reason }) => process.stderr.write(`\n  page ${page}: ${reason}; asking again (try ${attempt} of ${of})\n`),
    includeStdio: values["include-stdio"],
    ...(values["sandbox-image"] === undefined ? {} : { sandbox: { image: values["sandbox-image"] } }),
  });
  if (!values.quiet) {
    process.stderr.write("\r".padEnd(78) + "\r");
    if (corpus.stats.truncated) {
      process.stderr.write(`${yellow("registry paging stopped early; this is a partial corpus, not the whole registry.")}\n`);
    }
    process.stderr.write(
      `${dim(
        `${corpus.targets.length} target(s) from ${corpus.stats.latest} current registry entries ` +
          `(${corpus.stats.remote} remote, ${corpus.stats.stdioSandboxed} sandboxed stdio, ` +
          `${corpus.stats.stdioOnly - corpus.stats.stdioSandboxed} stdio skipped)`,
      )}\n`,
    );
  }

  const MARK = { baseline: dim("·"), stable: green("✓"), drifted: yellow("△"), rebaselined: dim("↺"), "auth-required": dim("🔒"), unreachable: red("✗") } as const;

  const result = await crawl({
    stateDir,
    corpus,
    timeoutMs: Number.parseInt(values.timeout, 10),
    concurrency: Number.parseInt(values.concurrency, 10),
    delayMs: Number.parseInt(values.delay, 10),
    hostDelayMs: Number.parseInt(values["host-delay"], 10),
    stateCommit,
    ...(deadlineMinutes === undefined ? {} : { deadline: startedAt + deadlineMinutes * 60_000 }),
    onProgress: values.quiet
      ? undefined
      : (done, total, name, outcome) => {
          process.stderr.write(`\r${dim(`[${String(done).padStart(4)}/${total}]`)} ${MARK[outcome]} ${name.slice(0, 48).padEnd(48)}`);
        },
  });
  if (!values.quiet) process.stderr.write("\r".padEnd(80) + "\r");
  return result;
}

const result = await (values.finish ? finishCrawl(stateDir) : run()).catch((error: unknown) => {
  if (!(error instanceof ProgressError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exit(2);
});

const stats = summarize(result.history);

if (result.unreadable.length > 0) {
  // An Actions annotation when it runs there, so the run page says so without opening the log.
  const prefix = process.env["GITHUB_ACTIONS"] === "true" ? "::warning::" : "warning: ";
  process.stderr.write(`${prefix}${result.unreadable.length} corpus file(s) could not be read; those servers start over: ${result.unreadable.slice(0, 5).join(", ")}${result.unreadable.length > 5 ? ", ..." : ""}\n`);
}
if (values.json) {
  process.stdout.write(`${JSON.stringify({ run: result.run, stats, baselines: result.baselines, unreadable: result.unreadable }, null, 2)}\n`);
} else {
  const { outcomes } = result.run;
  process.stdout.write(
    [
      "",
      bold(values.finish ? `Recorded the run of ${result.run.at}, which stopped before it ended` : `Crawled ${result.run.targets} server(s)`),
      // A run that started from nothing when it should not have is the failure that hid for a week.
      dim(`  compared against ${result.baselines} pinned server(s) from the previous run`),
      `  ${green(String(outcomes.stable))} unchanged · ${yellow(String(outcomes.drifted))} drifted · ${dim(String(outcomes.baseline))} new baseline` +
        ((outcomes.rebaselined ?? 0) > 0 ? dim(` · ${outcomes.rebaselined} re-baselined after a collector change, not compared`) : ""),
      `  ${dim(`${outcomes["auth-required"]} need credentials · ${outcomes.unreachable} unreachable`)}`,
      ...(result.run.notReached === undefined ? [] : [yellow(`  ${result.run.notReached} not read ${values.finish ? "before it stopped" : "before the deadline"}; they keep their previous reading`)]),
      ...(result.pruned.length > 0
        ? [dim(`  ${result.pruned.length} subject(s) dropped: no longer listed in the registry`), ""]
        : [""]),
      dim(`Change record: ${Object.keys(result.records.servers).length} server(s), ${result.events.size} with an event this run`),
      // The crawl died of this three days running before anything in its log said how close it was.
      dim(`Peak memory: ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`),
      "",
      stats.driftPerServerYear === null
        ? dim(
            stats.comparisons === 0
              ? "No rate yet. That needs a second run over the same servers."
              : `No rate yet: ${stats.serverDays.toFixed(1)} server-days observed, ${stats.serverDaysShortfall.toFixed(1)} more needed. ` +
                `So far ${stats.driftEvents} change(s) in ${stats.comparisons} comparison(s).`,
          )
        : `${bold("Drift rate:")} ${stats.driftPerServerYear.toFixed(2)} changes per server-year ` +
          dim(`(${stats.serversEverDrifted}/${stats.serversCompared} servers read twice or more ever changed, ${stats.serverDays.toFixed(1)} server-days observed)`),
      "",
      dim(`State in ${stateDir}`),
      "",
    ].join("\n"),
  );
}

const reportPath = values.report ?? join(stateDir, "drift-report.md");
await writeFile(reportPath, renderMarkdown(result.history, stats), "utf8");
await writeFile(join(stateDir, "drift-report.json"), `${JSON.stringify(stats, null, 2)}\n`, "utf8");
if (!values.quiet) process.stderr.write(`${dim(`report → ${reportPath}`)}\n`);
