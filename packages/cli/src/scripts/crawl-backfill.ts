/**
 * `pnpm crawl:backfill --state <dir>` -- rebuild the change record (records.json) from the state
 * branch's history, once, for the runs before the crawl kept one. See crawl/backfill.ts.
 *
 * `--state` is the state branch's working tree, with its full history: the record is built from
 * the branch's commits, up to the one checked out, and written into it. `--repo` and `--ref` read
 * the history from elsewhere, and `--out` writes the record elsewhere, for a look at it without a
 * checkout of the branch.
 */
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { backfillRecords } from "../crawl/backfill";
import { eventCount, RECORDS_FILE, writeRecords } from "../crawl/records";
import { dim, yellow } from "../lib/ui";

const { values } = parseArgs({
  options: {
    state: { type: "string", default: "crawl-state" },
    repo: { type: "string" },
    ref: { type: "string", default: "HEAD" },
    out: { type: "string" },
    force: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});

const stateDir = resolve(values.state);
const out = resolve(values.out ?? join(stateDir, RECORDS_FILE));

// Once: a record that exists holds events the branch's history may no longer reach. See records.ts.
if (!values.force && (await lstat(out).then(() => true, () => false))) {
  process.stderr.write(`${out} already exists; the backfill builds the record once. --force to rebuild it.\n`);
  process.exit(1);
}

const result = await backfillRecords({
  repo: resolve(values.repo ?? stateDir),
  ref: values.ref,
  onProgress: values.quiet ? undefined : (done, total) => process.stderr.write(`\r${dim(`  commit ${done}/${total}`)}   `),
});
if (!values.quiet) process.stderr.write("\r".padEnd(40) + "\r");
await writeRecords(out, result.records);

const servers = Object.values(result.records.servers);
const summary = {
  out,
  commits: result.commits,
  runs: result.runs,
  runsWithCommit: result.runsWithCommit,
  superseded: result.superseded,
  unattributed: result.unattributed,
  spans: result.spans,
  servers: servers.length,
  serversWithEvents: servers.filter((record) => record.events.length > 0).length,
  events: eventCount(result.records),
  driftEvents: servers.reduce((sum, record) => sum + record.driftEvents, 0),
  compared: result.compared,
  skipped: result.skipped,
  crossCheck: {
    matching: result.crossCheck.matching,
    mismatched: result.crossCheck.mismatched,
    runOnly: result.crossCheck.runOnly.length,
    diffOnly: result.crossCheck.diffOnly.length,
    runOnlyByReason: result.crossCheck.runOnly.reduce<Record<string, number>>((counts, miss) => ({ ...counts, [miss.reason]: (counts[miss.reason] ?? 0) + 1 }), {}),
  },
};

if (values.json) {
  process.stdout.write(`${JSON.stringify({ ...summary, runOnly: result.crossCheck.runOnly, diffOnly: result.crossCheck.diffOnly }, null, 2)}\n`);
} else {
  const lines = [
    `Rebuilt the change record from ${result.commits} commit(s) holding ${result.runsWithCommit} of ${result.runs} run(s)`,
    dim(`  ${summary.servers} server(s), ${summary.serversWithEvents} with events, ${summary.events} event(s) against ${summary.driftEvents} counted in history.json`),
    dim(`  ${result.compared} reading(s) compared; skipped ${result.skipped.rebaselined} re-baselined, ${result.skipped.unreachable} unreachable, ${result.skipped.unreadable} unreadable`),
    `  ${summary.crossCheck.matching} server(s) match history.json's driftEvents, ${summary.crossCheck.mismatched} do not`,
  ];
  if (result.superseded.length > 0) lines.push(dim(`  superseded by a later commit holding the same run: ${result.superseded.join(", ")}`));
  if (result.unattributed.length > 0) lines.push(yellow(`  commit(s) holding no run history.json lists: ${result.unattributed.join(", ")}`));
  for (const span of result.spans) lines.push(yellow(`  ${span.from.slice(0, 12)}..${span.to.slice(0, 12)} spans ${span.runs.length} runs; one event per server where there may have been more`));
  if (result.crossCheck.runOnly.length > 0) lines.push(yellow(`  runs that counted drift the rebuild has no event for: ${JSON.stringify(summary.crossCheck.runOnlyByReason)}`));
  if (result.crossCheck.diffOnly.length > 0) lines.push(yellow(`  events the runs did not count: ${result.crossCheck.diffOnly.length}`));
  lines.push(dim(`record → ${out}`), "");
  process.stdout.write(`${lines.join("\n")}\n`);
}
