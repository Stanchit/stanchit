import type { SandboxSetting } from "../plugins/measure";

/** The commands `--container` is for: those that start the servers a config names, to read them. */
export const CONTAINER_COMMANDS: readonly string[] = ["init", "check", "review", "push"];

/**
 * Whether servers are started in containers: `--container`, or `STANCHIT_CONTAINER=on` (or `1`,
 * `true`, `yes`); `off`, `0`, `false`, `no` and an empty value leave it to the flag. Any other value
 * is refused rather than guessed at: read as off, a misspelt one would start the servers on the
 * machine for somebody who asked for the opposite.
 */
export function containerSetting(flag: boolean, env: NodeJS.ProcessEnv = process.env): { container: boolean } | { problem: string } {
  const written = env["STANCHIT_CONTAINER"];
  const value = (written ?? "").trim().toLowerCase();
  if (["on", "1", "true", "yes"].includes(value)) return { container: true };
  if (["", "off", "0", "false", "no"].includes(value)) return { container: flag };
  return { problem: `STANCHIT_CONTAINER must be on or off, got "${written}". Nothing was started.` };
}

/** Flags shared by the commands that talk to servers. */
export interface CommonOptions {
  projectRoot: string;
  lockPath: string;
  configFiles: string[];
  timeoutMs: number;
  allowUnreachable: boolean;
  /**
   * A server whose listing could not be read in full warns instead of failing. Off by default:
   * a check that passes over a surface it only partly saw is asserting something it does not know.
   */
  allowPartial?: boolean;
  format: "human" | "json" | "sarif" | "junit" | "code-quality";
  /**
   * Whether steering passages appear in SARIF. Off by default and deliberately a flag: a SARIF
   * result becomes a code-scanning alert, and an alert is a gate wherever a team requires zero
   * open alerts. A regular expression over prose should not acquire that by default.
   */
  sarifSteering?: boolean;
  /**
   * Post the findings onto the pull request being reviewed.
   *
   * Separate from `format`, because it is a delivery and not a rendering: a job usually wants
   * the human report in its log and the comment on the pull request, and making them exclusive
   * would mean choosing which of the two readers to serve.
   */
  comment?: boolean;
  /**
   * Whether to establish what each stdio server runs -- a registry lookup, or a file hash.
   *
   * On by default. Off for an air-gapped run, where every lookup would fail slowly and say so;
   * a pin the configuration names exactly is kept either way.
   */
  provenance?: boolean;
  /**
   * Whether to look up known advisories for the exact npm and PyPI releases the servers run, on
   * osv.dev. On by default; `--no-advisories` turns it off, as do `STANCHIT_ADVISORIES=off` and
   * `policy.advisories.lookup: false` in mcp.lock.
   */
  advisories?: boolean;
  /** `--targets`, or `STANCHIT_TARGETS=on`: `push` also says where the servers' variables point, credentials left out (`lib/targets.ts`). */
  targets?: boolean;
  /** For tests, which must never reach osv.dev: what the advisory lookup fetches with. */
  advisoryFetch?: typeof fetch;
  /** Read user-level client configs too (`--user-configs`). Their servers then go into the lock. */
  userConfigs?: boolean;
  /**
   * `--no-sandbox`: `init` and `review` start no plugin's own server in a sandbox, even with a
   * person at the terminal and Docker running.
   */
  noSandbox?: boolean;
  /** For tests: the sandbox `init` and `review` use, or why there is none, in place of deciding. */
  sandbox?: SandboxSetting;
  /**
   * `--container`, or `STANCHIT_CONTAINER=on`: start each stdio server a config names in a Docker
   * container, never on this machine. One that cannot be is not audited.
   */
  container?: boolean;
  /**
   * `--start-servers`: `init` and `review` start the servers `mcp.lock` does not pin as they start
   * now without asking, which is how they run with no terminal. The commands are shown either way.
   */
  startServers?: boolean;
}
