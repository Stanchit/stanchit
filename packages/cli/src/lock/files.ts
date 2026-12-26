/**
 * Reading a file the configuration under audit names, without letting it choose what "reading" means.
 *
 * Every path here comes from a config file or a launcher's settings, so from a pull request. A
 * plain `readFile` on one was unbounded: `node ./pipe.js` with `pipe.js` a FIFO held `init` past
 * its `--timeout` until something killed it, and `node /dev/zero` (or a symlink to it, which git
 * can carry) read until the process ran out of memory. Only a regular file is read, up to a size
 * no artifact or config file reaches, and the check is made on the descriptor that is read, so
 * the path cannot be swapped for something else between the look and the read.
 *
 * The open is non-blocking: opening a FIFO for reading otherwise waits for a writer, before there
 * is a descriptor to ask what it is.
 */
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { hashContent, runByShell, SHEBANG_BYTES, sha256, TextHash } from "@stanchit/core/lock/file-digest";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Larger than any server binary a launcher runs (a `bun build --compile` binary is about 100 MB). */
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
/** Larger than any launcher configuration file. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const CHUNK = 64 * 1024;

/** A file that could not be pinned, said as the end of a sentence about it: "server.js is a directory". */
export interface Unreadable {
  problem: string;
}

function openProblem(error: unknown): Unreadable {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return { problem: "does not exist" };
  if (code === "EISDIR") return { problem: "is a directory" };
  if (code === "EACCES" || code === "EPERM") return { problem: "cannot be read (permission denied)" };
  if (code === "ELOOP") return { problem: "is a symbolic link that does not resolve" };
  return { problem: `cannot be read (${code ?? (error as Error).message})` };
}

// Moved to @stanchit/core so the control plane hashes a committed file as the collector does; re-exported for the CLI's own imports.
export { hashContent, runByShell, sha256 };

function tooLarge(max: number): Unreadable {
  return { problem: `is larger than ${max >= 1024 * 1024 ? `${Math.round(max / (1024 * 1024))} MB` : `${Math.ceil(max / 1024)} KB`}` };
}

function kindProblem(stat: { isDirectory(): boolean; isFile(): boolean; size: number }, max: number): Unreadable | undefined {
  if (stat.isDirectory()) return { problem: "is a directory" };
  if (!stat.isFile()) return { problem: "is not a regular file" };
  if (stat.size > max) return tooLarge(max);
  return undefined;
}

/**
 * The sha256 of a regular file, streamed, or why it is not one this tool will read.
 *
 * Text is hashed with CRLF read as LF. Git for Windows checks files out with CRLF by default
 * (`core.autocrlf=true`), so a lock made there pinned bytes a Linux checkout of the same commit
 * does not have, and CI failed with `server.artifact.changed` on code nobody touched. Git converts
 * only what it takes for text, and never a file with a NUL byte in it; a file with one is hashed as
 * its bytes, since a CR changed in a binary is a real change. So is a script a shell runs
 * (`runByShell`), for which a CR is a change of meaning: its line endings changed alone compared
 * clean, and are now a change. Found in a security review. A file with no CRLF in it hashes as
 * before, so every pin of an LF file keeps matching.
 *
 * `pinned` is what a lock holds for this file. When the file's own bytes hash to it, as for a lock
 * written from a CRLF checkout before this, it is the answer: the file is exactly what was pinned.
 */
export async function hashRegularFile(path: string, max = MAX_ARTIFACT_BYTES, pinned?: string): Promise<{ integrity: string } | Unreadable> {
  let handle;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    return openProblem(error);
  }
  try {
    const refused = kindProblem(await handle.stat(), max);
    if (refused) return refused;
    const bytes = createHash("sha256");
    const text = new TextHash();
    let binary = false;
    const buffer = Buffer.allocUnsafe(CHUNK);
    let total = 0;
    // A copy: the buffer is read into again.
    let head = Buffer.alloc(0);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      // A file still growing past the limit is refused as one that started past it.
      if (total > max) return tooLarge(max);
      const chunk = buffer.subarray(0, bytesRead);
      if (head.length < SHEBANG_BYTES) head = Buffer.concat([head, chunk.subarray(0, SHEBANG_BYTES - head.length)]);
      bytes.update(chunk);
      if (!binary && chunk.includes(0)) binary = true;
      if (!binary) text.update(chunk);
    }
    const raw = `sha256:${bytes.digest("hex")}`;
    if (binary || !text.crlf || runByShell(path, head)) return { integrity: raw };
    return { integrity: pinned === raw ? raw : text.digest() };
  } catch (error) {
    return openProblem(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** A small regular file's text, or why not. For configuration files read asynchronously. */
export async function readRegularFile(path: string, max = MAX_CONFIG_BYTES): Promise<string | Unreadable> {
  let handle;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    return openProblem(error);
  }
  try {
    const refused = kindProblem(await handle.stat(), max);
    if (refused) return refused;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.allocUnsafe(CHUNK);
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) return tooLarge(max);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch (error) {
    return openProblem(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** What is said of a file in the repository that a symbolic link takes outside it. */
export const LEAVES_PROJECT = "is a symbolic link to outside the repository, which is not followed";

function outside(fromRoot: string): boolean {
  return fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
}

/**
 * Whether a path inside `root`, as written, is really somewhere else: it, or a folder on the way to
 * it, is a symbolic link that leads out. git commits a link as a link, and the file it leads to is
 * not the repository's. A path written outside `root` (a file named on the command line) is the
 * person's own choice and is not asked about, and one that does not resolve is left for the read
 * to report.
 */
export async function leavesProject(path: string, root: string): Promise<boolean> {
  if (outside(relative(resolve(root), resolve(path)))) return false;
  const real = await realpath(path).catch(() => undefined);
  if (real === undefined) return false;
  const realRoot = await realpath(root).catch(() => resolve(root));
  return outside(relative(realRoot, real));
}

/** `readRegularFile` for a file in the repository, refusing one a link takes outside it (`leavesProject`). */
export async function readProjectFile(path: string, root: string, max = MAX_CONFIG_BYTES): Promise<string | Unreadable> {
  if (await leavesProject(path, root)) return { problem: LEAVES_PROJECT };
  return readRegularFile(path, max);
}

/** A small regular file's bytes, synchronously, or why not. For configuration files. */
export function readRegularFileSync(path: string, max = MAX_CONFIG_BYTES): Buffer | Unreadable {
  let fd: number;
  try {
    fd = openSync(path, READ_FLAGS);
  } catch (error) {
    return openProblem(error);
  }
  try {
    const refused = kindProblem(fstatSync(fd), max);
    if (refused) return refused;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.allocUnsafe(CHUNK);
      const bytesRead = readSync(fd, buffer, 0, CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) return tooLarge(max);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    return openProblem(error);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Nothing to do about a descriptor that will not close.
    }
  }
}

