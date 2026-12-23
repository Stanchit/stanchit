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
export default defineConfig({
  entry: ["src/index.ts", "src/changes.ts", "src/lock/*.ts", "src/diff/*.ts", "src/runtime/*.ts", "src/adapters/*.ts", "src/config/*.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
  clean: true,
});
