import { readdirSync } from "node:fs";
import { defineConfig } from "tsup";

/*
 * Subpath entries, not a single bundle. The CLI and the control plane both import narrow paths
 * (`@stanchit/core/lock/canonical`, `@stanchit/core/diff/schema`), and collapsing those into
 * one entry would make every consumer pull the whole engine to canonicalize one object.
 *
 * The config readers (`@stanchit/core/config/project` and its neighbours) are entries of their own
 * and are not re-exported from `index.ts`: they need the TOML, YAML and schema parsers, which
 * tsup leaves external as `dependencies`, and a consumer that only diffs locks never loads them.
 *
 * `dts` is not optional here: the control plane consumes this from npm as compiled JavaScript,
 * and the types are the contract that keeps both sides reaching the same answer.
 */

/** The folders whose every module is an entry of its own. */
export const ENTRY_FOLDERS = ["lock", "diff", "runtime", "adapters", "config"] as const;

/*
 * The entries go to tsup as an object, output name to source, in sorted order. esbuild orders the
 * imports between shared chunks, and so their content hashes and names, by entry order, and tsup
 * passes any array of entries, plain paths included, through tinyglobby, which returns files in the
 * order its concurrent crawl meets them: nine orders in thirty runs on one machine. Two builds of
 * the same commit then packed different chunks, and release.yml's independent rebuild refused
 * 0.34.0's first build. tsup hands an object to esbuild as it is, so every build packs the same bytes.
 */
const SOURCES = [
  "src/index.ts",
  "src/changes.ts",
  ...ENTRY_FOLDERS.flatMap((folder) =>
    readdirSync(`src/${folder}`, { withFileTypes: true })
      .filter((file) => file.isFile() && file.name.endsWith(".ts"))
      .map((file) => `src/${folder}/${file.name}`),
  ),
].sort();

/** Each entry's output path under `dist`, without the extension, and its source. */
export const ENTRIES: Record<string, string> = Object.fromEntries(
  SOURCES.map((source) => [source.slice("src/".length, -".ts".length), source]),
);

export default defineConfig({
  entry: ENTRIES,
  format: ["esm"],
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
  clean: true,
});
