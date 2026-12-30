/**
 * What `init` and `review` show, and ask, before they start a server `mcp.lock` does not pin.
 *
 * Both start every stdio server a config names, to read it, and a config is a checkout's to write:
 * a pull request's, or a plugin's that changed upstream. Run on a contributor's branch, `review` ran
 * the branch's new commands, as the person running it and with their files and credentials, before
 * it showed a single change, and then said it needed a terminal. A client asks before it starts a
 * project's servers; so do these, for every launch the lock does not already pin as it starts now.
 */
import { createInterface } from "node:readline/promises";
import type { UnpinnedLaunch } from "../audit";
import { describeLaunch } from "../audit";
import { bold, dim, red, visibleControls, yellow } from "../lib/ui";
import { isPluginServerKey } from "../lock/types";

/** One launch, as a person checks it: the command as written (credentials left out), where it starts, what else it loads. */
export function launchLines(launch: UnpinnedLaunch): string[] {
  const { transport } = launch;
  // As the lock would record it, so a credential written into it is already left out.
  const command = [transport.command, ...(transport.args ?? [])].join(" ");
  const lines = [`  ${bold(visibleControls(launch.server))}  ${dim(visibleControls(`${launch.file} · ${launch.why}`))}`, `      ${visibleControls(command)}`];
  const where = [...(transport.cwd !== undefined ? [`in ${transport.cwd}`] : []), ...(transport.envKeys !== undefined ? [`env ${transport.envKeys.join(", ")}`] : [])];
  if (where.length > 0) lines.push(`      ${dim(visibleControls(where.join(" · ")))}`);
  for (const line of launch.launch ? describeLaunch(launch.launch) : []) lines.push(`      ${dim(visibleControls(line))}`);
  return lines;
}

export interface LaunchConsent {
  command: "init" | "review";
  /** A person at a terminal, who can be asked. */
  interactive: boolean;
  /** `--start-servers`: start them without asking. */
  startServers: boolean;
  /** `--container`: those a config names start in a container; those a plugin brings, still here. */
  container?: boolean;
}

/** What starting these gives them, for whoever is asked. */
function whereTheyRun(launches: readonly UnpinnedLaunch[], container: boolean): string {
  const here = "runs here as you, with your files and credentials";
  if (!container) return `Each ${here}:`;
  const brought = launches.filter((launch) => isPluginServerKey(launch.server)).length;
  const there = "starts in a Docker container (--container), with the network, the variables its config names, and the project read-only when it uses it";
  if (brought === 0) return `Each ${there}:`;
  return brought === launches.length ? `Each is brought by a plugin, which --container does not cover, and ${here}:` : `Each one a config names ${there}. Each one a plugin brings ${here}:`;
}

/** `captureAll`'s `confirmLaunches.confirm`: shows the launches, and says whether they may start. */
export function askToStart(consent: LaunchConsent): (launches: readonly UnpinnedLaunch[]) => Promise<boolean> {
  return async (launches) => {
    const count = launches.length === 1 ? "1 server" : `${launches.length} servers`;
    const list = [
      bold(`${consent.command} ${consent.startServers ? "is starting" : "would start"} ${count} that mcp.lock does not pin as ${launches.length === 1 ? "it starts" : "they start"} now.`),
      dim(whereTheyRun(launches, consent.container === true)),
      "",
      ...launches.flatMap(launchLines),
      "",
    ].join("\n");

    if (consent.startServers) {
      process.stderr.write(`${list}${dim("Started without asking (--start-servers).")}\n\n`);
      return true;
    }
    if (!consent.interactive) {
      process.stderr.write(
        `${list}${red("There is no terminal to ask, so nothing was started.")} Read them, then run ${consent.command} at a terminal, or pass --start-servers to start them without asking.\n`,
      );
      return false;
    }
    process.stdout.write(list);
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await readline.question(`  Start ${launches.length === 1 ? "it" : "them"}? [y/N] `)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return true;
    } finally {
      readline.close();
    }
    process.stdout.write(`${yellow("Nothing was started.")} Read the config that names ${launches.length === 1 ? "it" : "them"}, then run ${consent.command} again.\n`);
    return false;
  };
}
