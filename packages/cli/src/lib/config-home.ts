import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * The directory this tool keeps its own files under: `$XDG_CONFIG_HOME`, or `~/.config`.
 *
 * Only an absolute `XDG_CONFIG_HOME` counts. The XDG Base Directory specification says a relative
 * one is invalid and to be ignored, and taking it as given put `login`'s tokens under whatever
 * directory the command ran in: an empty value (`XDG_CONFIG_HOME=`, which `??` lets through) or a
 * relative one wrote `stanchit/auth/<hash>.json` inside the project, where `git add -A` commits it.
 */
export function configHome(): string {
  const configured = process.env["XDG_CONFIG_HOME"];
  return configured !== undefined && isAbsolute(configured) ? configured : join(homedir(), ".config");
}

/** This tool's own folder in the config home, where `login`, telemetry, the sandbox and the device job keep theirs. */
export function stanchitHome(): string {
  return join(configHome(), "stanchit");
}
