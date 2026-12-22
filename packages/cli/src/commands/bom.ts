/**
 * `stanchit bom`: a CycloneDX bill of materials of what `mcp.lock` pins.
 *
 * Read from the lock and nothing else: no server is started and nothing is fetched, so it runs
 * anywhere the lock is, offline included, and two runs over one lock write the same bytes. The
 * BOM itself is `@stanchit/core`'s, which the control plane writes from an organization's
 * approvals too. Known advisories are not looked up here: a tool that reads a BOM, such as
 * Dependency-Track, matches each package URL against its own sources.
 */
import { dirname, relative, resolve, sep } from "node:path";
import { bomInputFromLock, cyclonedx } from "@stanchit/core";
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { dim, green, red, visibleControls } from "../lib/ui";
import { VERSION } from "../lib/version";
import { readLockfile } from "../lock/io";
import { isMcpServer, isPlugin } from "../lock/types";
import { LinkRefused, writeUnlinked } from "./policy";

export interface BomCommandOptions {
  projectRoot: string;
  lockPath: string;
  /** A file to write; absent, the BOM goes to standard output. Resolved against the project root. */
  out?: string;
  /** The name the BOM gives what it describes. Absent, it names no root component. */
  project?: string;
  /** Anything after `bom` on the command line, which it does not take. */
  extra?: string[];
}

export async function runBom(options: BomCommandOptions): Promise<ExitCode> {
  if ((options.extra?.length ?? 0) > 0) {
    process.stderr.write(`${red(`bom takes no arguments, and was given ${visibleControls(options.extra!.join(" "))}.`)}\n`);
    return EXIT_INCOMPLETE;
  }
  const lock = await readLockfile(options.lockPath, { projectRoot: options.projectRoot });
  const text = cyclonedx(bomInputFromLock(lock), {
    tool: { name: "stanchit", version: VERSION },
    ...(options.project === undefined || options.project === "" ? {} : { subject: { name: options.project } }),
  });
  if (options.out === undefined) {
    process.stdout.write(text);
    return EXIT_CLEAN;
  }

  const target = resolve(options.projectRoot, options.out);
  // Inside the project every directory on the way is checked, as policy export does; outside it, the file itself.
  const inside = target.startsWith(`${options.projectRoot}${sep}`);
  try {
    await writeUnlinked(inside ? options.projectRoot : dirname(target), target, text);
  } catch (error) {
    const message =
      error instanceof LinkRefused
        ? `${relative(options.projectRoot, error.message) || error.message} is a symbolic link, and bom does not write through one: a checkout can commit a link there to send the file anywhere. Remove it, or pass another --out.`
        : (error as Error).message;
    process.stderr.write(`${red(visibleControls(message))}\n`);
    return EXIT_INCOMPLETE;
  }
  const subjects = Object.values(lock.subjects);
  const servers = subjects.filter(isMcpServer).length;
  const plugins = subjects.filter(isPlugin).length;
  const unaudited = Object.keys(lock.unaudited ?? {}).length;
  process.stdout.write(
    `${green("wrote")} ${visibleControls(relative(options.projectRoot, target) || target)} ${dim(`(CycloneDX: ${servers} server(s), ${plugins} plugin(s)${unaudited > 0 ? `, ${unaudited} unaudited` : ""})`)}\n`,
  );
  return EXIT_CLEAN;
}
