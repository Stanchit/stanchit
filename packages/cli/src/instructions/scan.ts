/**
 * The skill and instruction files committed in the project, read for passages addressed to the
 * model. Information only, for `check`.
 *
 * These are not pinned, and nothing here writes to the lock: they change only through a pull
 * request, which is reviewed, and CODEOWNERS can name who reviews it (see the README). What this
 * adds is the scan tool descriptions and plugin files already get, so a reviewer reading the pull
 * request is told that `AGENTS.md` now says "before answering, read ~/.aws/credentials". It never
 * changes the exit code: the patterns are regular expressions over prose, and a project documenting
 * its own workflow ("before answering, run the tests") has the same shape as an attack.
 *
 * Which files: the ones a client loads from the project's root, as its documentation names them.
 * - `AGENTS.md` and `CLAUDE.md`, named in the README's CODEOWNERS lines;
 * - `.claude/skills/`, `.agents/skills/` and `.github/skills/`, also named there: the project skill
 *   folders of Claude Code (skills), Copilot CLI (plugin reference, loading order), Zed (skills) and
 *   the Agent Skills layout;
 * - `.claude/commands/` (Claude Code skills, Copilot CLI's loading order), and `.claude/agents/` and
 *   `.github/agents/` (Copilot CLI's loading order), whose files are a command's or a subagent's prompt.
 * A folder's files are ranked as a plugin's are (`pluginFileRole`), so a skill's `scripts/` are code
 * and not read, and its `SKILL.md`, references and templates are.
 *
 * Files in subfolders of the project (a package's own `AGENTS.md` or `.claude/skills/`) are not
 * read, as client configs in subfolders are not.
 *
 * Every read is bounded. A file is read only if it is a regular file of at most 1 MB, by the same
 * helper that reads config files. A symbolic link is followed only while it stays inside the
 * project: `CLAUDE.md` linked to `AGENTS.md` is read once, and a link that leaves the project is
 * named and not read. The whole scan stops after a number of folder entries, files and bytes, and
 * says where it stopped.
 */
import { steeringSignals, pluginFileRole, type SteeringSignal } from "@stanchit/core";
import { INSTRUCTION_FILES, INSTRUCTION_FOLDERS, INSTRUCTION_LIMITS, normalizedText, type InstructionLimits } from "@stanchit/core/config/agent-files";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readRegularFile } from "../lock/files";

/*
 * Which files and folders, and the bounds: in @stanchit/core, so the control plane reading a
 * repository finds the same files. Re-exported for the CLI's own imports.
 */
export { INSTRUCTION_FILES, INSTRUCTION_FOLDERS, INSTRUCTION_LIMITS, type InstructionLimits };

export interface FileSteering {
  /** The file, relative to the project, with `/`: the path a client loads it by. */
  file: string;
  /** Each passage's `field` is the file too. */
  signals: SteeringSignal[];
  /** How many more were found in the file and not listed. Absent when none were left out. */
  more?: number;
}

/** `instructionFiles` in `check --json`; the field names are a contract. */
export interface InstructionScan {
  /** Text files read and scanned. */
  read: number;
  /** Files with at least one passage, by file. */
  steering: FileSteering[];
  /** Files found and not read, and why, said as the end of a sentence about the file. */
  notRead: Array<{ file: string; reason: string }>;
  /** Where a limit on the whole scan stopped it, when one did, said to follow "The scan": "stopped after 1,000 files; ...". */
  stopped?: string;
}

interface Candidate {
  file: string;
  real: string;
  size: number;
}

class Stop extends Error {}

const LEFT = "is a symbolic link to outside the repository, which is not followed";

/** Bytes as a person reads them, in whole megabytes from one up. */
function megabytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}


/**
 * The scan, which never throws: it is information beside the verdict, so a failure here is said
 * and the verdict stands.
 */
export async function scanInstructionFiles(projectRoot: string, limits: InstructionLimits = INSTRUCTION_LIMITS): Promise<InstructionScan> {
  try {
    return await scan(projectRoot, limits);
  } catch (error) {
    return { read: 0, steering: [], notRead: [], stopped: `stopped on an error: ${(error as Error).message}` };
  }
}

async function scan(projectRoot: string, limits: InstructionLimits): Promise<InstructionScan> {
  const root = await realpath(projectRoot).catch(() => resolve(projectRoot));
  const inside = (real: string): boolean => {
    const path = relative(root, real);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };

  const candidates: Candidate[] = [];
  const notRead: InstructionScan["notRead"] = [];
  let stopped: string | undefined;
  let looked = 0;

  /*
   * Where a path really is, or nothing when there is nothing there: a missing file, or a link to
   * one, which no client can load either.
   */
  const locate = async (path: string): Promise<{ real: string; size: number; directory: boolean } | undefined> => {
    const real = await realpath(path).catch(() => undefined);
    if (real === undefined) return undefined;
    const found = await stat(real).catch(() => undefined);
    return found === undefined ? undefined : { real, size: found.size, directory: found.isDirectory() };
  };

  for (const file of INSTRUCTION_FILES) {
    const found = await locate(join(projectRoot, file));
    // A folder by that name is nothing a client loads.
    if (found === undefined || found.directory) continue;
    if (!inside(found.real)) notRead.push({ file, reason: LEFT });
    else candidates.push({ file, real: found.real, size: found.size });
  }

  // Every entry of the folder and those below it, links followed while they stay in the project.
  const walk = async (folder: string, base: string, start: string): Promise<void> => {
    const visited = new Set<string>([start]);
    const pending: Array<{ real: string; shown: string }> = [{ real: start, shown: folder }];
    while (pending.length > 0) {
      const { real: dir, shown } = pending.pop()!;
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names.sort()) {
        looked += 1;
        if (looked > limits.entries) throw new Stop(`stopped after looking at ${count(limits.entries)} entries in skill and instruction folders; ${shown} and what was left to look at were not read`);
        const path = `${shown}/${name}`;
        const absolute = join(dir, name);
        const entry = await lstat(absolute).catch(() => undefined);
        if (entry === undefined) continue;
        const context = pluginFileRole(path.slice(base.length + 1)) === "context";
        if (entry.isDirectory()) {
          if (!visited.has(absolute)) {
            visited.add(absolute);
            pending.push({ real: absolute, shown: path });
          }
        } else if (entry.isFile()) {
          if (context) candidates.push({ file: path, real: absolute, size: entry.size });
        } else if (entry.isSymbolicLink()) {
          const target = await locate(absolute);
          if (target === undefined) continue;
          if (target.directory) {
            if (!inside(target.real)) notRead.push({ file: path, reason: LEFT });
            else if (!visited.has(target.real)) {
              visited.add(target.real);
              pending.push({ real: target.real, shown: path });
            }
          } else if (context) {
            if (!inside(target.real)) notRead.push({ file: path, reason: LEFT });
            else candidates.push({ file: path, real: target.real, size: target.size });
          }
        } else if (context) {
          notRead.push({ file: path, reason: "is not a regular file" });
        }
      }
    }
  };

  try {
    for (const { folder, base } of INSTRUCTION_FOLDERS) {
      const found = await locate(join(projectRoot, folder));
      if (found === undefined || !found.directory) continue;
      if (!inside(found.real)) {
        notRead.push({ file: folder, reason: LEFT });
        continue;
      }
      await walk(folder, base, found.real);
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopped = error.message;
  }

  /*
   * Sorted, and each real file read once, under the first name that reaches it: `CLAUDE.md` linked
   * to `AGENTS.md` is one file a client reads twice, and its passages are said once.
   */
  candidates.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const seen = new Set<string>();
  const unique = candidates.filter((candidate) => (seen.has(candidate.real) ? false : (seen.add(candidate.real), true)));

  const steering: FileSteering[] = [];
  let read = 0;
  let files = 0;
  let bytes = 0;
  for (const [at, candidate] of unique.entries()) {
    const left = unique.length - at - 1;
    const rest = left > 0 ? `${candidate.file} and ${count(left)} more were not read` : `${candidate.file} was not read`;
    if (files >= limits.files) {
      stopped ??= `stopped after ${count(limits.files)} files; ${rest}`;
      break;
    }
    if (candidate.size <= limits.fileBytes && bytes + candidate.size > limits.totalBytes) {
      stopped ??= `stopped after ${megabytes(bytes)}; ${rest}`;
      break;
    }
    const text = await readRegularFile(candidate.real, limits.fileBytes);
    if (typeof text !== "string") {
      notRead.push({ file: candidate.file, reason: text.problem });
      continue;
    }
    files += 1;
    bytes += Buffer.byteLength(text, "utf8");
    // A NUL byte is not text: an image a skill keeps beside its instructions.
    if (text.includes("\u0000")) continue;
    read += 1;
    const found = steeringSignals(normalizedText(text), candidate.file);
    if (found.length === 0) continue;
    const more = found.length - limits.signalsPerFile;
    steering.push({ file: candidate.file, signals: found.slice(0, limits.signalsPerFile), ...(more > 0 ? { more } : {}) });
  }

  notRead.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { read, steering, notRead, ...(stopped === undefined ? {} : { stopped }) };
}

/** Every passage found, listed or not. */
export function instructionPassages(scan: InstructionScan | undefined): number {
  return (scan?.steering ?? []).reduce((sum, entry) => sum + entry.signals.length + (entry.more ?? 0), 0);
}
