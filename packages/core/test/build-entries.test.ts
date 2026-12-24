/**
 * The build's entries, in a fixed order. esbuild orders the imports between shared chunks by entry
 * order, so an order that changes between machines packs different bytes from the same commit, and
 * release.yml's independent rebuild refuses the release, as it refused 0.34.0's first build. tsup
 * re-globs an array of entries, which loses any order it was given, so they go as an object.
 */
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import config, { ENTRIES, ENTRY_FOLDERS } from "../tsup.config";

describe("the build's entries", () => {
  it("go to tsup as an object, which it hands to esbuild without globbing", () => {
    expect(Array.isArray((config as { entry: unknown }).entry)).toBe(false);
    expect((config as { entry: unknown }).entry).toBe(ENTRIES);
  });

  it("are in sorted order, so every machine gives esbuild the same order", () => {
    const names = Object.keys(ENTRIES);
    expect(names).toEqual([...names].sort());
    expect(Object.values(ENTRIES)).toEqual([...Object.values(ENTRIES)].sort());
  });

  it("are the package root, changes, and every module in each entry folder, each built to its own path", () => {
    const expected = ["src/index.ts", "src/changes.ts"];
    for (const folder of ENTRY_FOLDERS) {
      for (const name of readdirSync(`src/${folder}`)) {
        if (name.endsWith(".ts")) expected.push(`src/${folder}/${name}`);
      }
    }
    expect([...Object.values(ENTRIES)].sort()).toEqual(expected.sort());
    for (const [name, source] of Object.entries(ENTRIES)) expect(`src/${name}.ts`).toBe(source);
  });
});
