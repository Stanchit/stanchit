#!/usr/bin/env node
/**
 * `stanchit` entry point.
 *
 * `stanchit hook` runs before every MCP tool call on a developer's machine, so it is dispatched
 * before the rest of the CLI is loaded: the bundle keeps each module behind a dynamic import from
 * running until it is imported, and the hook imports only what it reads. Every other command is
 * `cli.ts`.
 */
if (process.argv[2] === "hook") {
  const { runHook } = await import("./commands/hook");
  // At once: a deadline that won leaves the input's read pending, and nothing else is to be waited for.
  process.exit(await runHook(process.argv[3]));
} else {
  await import("./cli");
}

export {};
