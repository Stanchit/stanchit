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

function tooLarge(max: number): Unreadable {
  return { problem: `is larger than ${max >= 1024 * 1024 ? `${Math.round(max / (1024 * 1024))} MB` : `${Math.ceil(max / 1024)} KB`}` };
}

function kindProblem(stat: { isDirectory(): boolean; isFile(): boolean; size: number }, max: number): Unreadable | undefined {
  if (stat.isDirectory()) return { problem: "is a directory" };
  if (!stat.isFile()) return { problem: "is not a regular file" };
  if (stat.size > max) return tooLarge(max);
  return undefined;
}

const CR = 0x0d;
const LF = 0x0a;

/**
 * A text file's sha256 with each CRLF read as LF, fed as the file streams past. A CR at the end of
 * one chunk waits to see whether the next starts with LF.
 */
class TextHash {
  private readonly hash = createHash("sha256");
  private pendingCR = false;
  /** Whether a CRLF was read, so the raw bytes hash differently from the text. */
  crlf = false;

  update(chunk: Buffer): void {
    let start = 0;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (chunk[0] === LF) this.crlf = true;
      else this.hash.update(Buffer.of(CR));
    }
    for (let at = chunk.indexOf(CR); at >= 0; at = chunk.indexOf(CR, at + 1)) {
      if (at === chunk.length - 1) {
        this.hash.update(chunk.subarray(start, at));
        this.pendingCR = true;
        return;
      }
      if (chunk[at + 1] === LF) {
        this.hash.update(chunk.subarray(start, at));
        start = at + 1;
        this.crlf = true;
      }
    }
    this.hash.update(chunk.subarray(start));
  }

  digest(): string {
    if (this.pendingCR) this.hash.update(Buffer.of(CR));
    return `sha256:${this.hash.digest("hex")}`;
  }
}

/** A shell's own extension. Lowercase; a name is compared in lowercase. */
const SHELL_FILE = /\.(?:sh|bash|zsh|ksh|dash)$/;
/** The shells a `#!` line can name, by the name of the program. */
const SHELLS = new Set(["sh", "bash", "zsh", "ksh", "mksh", "dash", "ash", "busybox"]);
/** As much of a file as the kernel reads for its `#!` line (Linux's `BINPRM_BUF_SIZE`). */
const SHEBANG_BYTES = 256;

/**
 * Whether a shell runs this file: its name ends in a shell's extension, or its `#!` line names a
 * shell, directly or through `env` (`#!/usr/bin/env -S bash -e`). `head` is the file's start.
 *
 * A shell keeps the CR of a CRLF as part of the line, so for such a file the line endings are part
 * of what it means: `break\r` is a command that does not exist, and `fi\r` leaves an `if` open. It
 * is hashed as its bytes, never as text with CRLF read as LF. A script a shell runs under another
 * name and with no `#!` line (`bash ./start`) is not told apart, as the lock holds only hashes.
 */
export function runByShell(path: string, head: Buffer): boolean {
  if (SHELL_FILE.test(path.toLowerCase())) return true;
  if (head[0] !== 0x23 || head[1] !== 0x21) return false;
  const end = head.indexOf(LF);
  const line = head.subarray(2, Math.min(end < 0 ? head.length : end, SHEBANG_BYTES)).toString("latin1");
  // The CR a CRLF line ends in is a separator here, as it is not to the kernel: either way the line names a shell.
  const words = line.split(/[ \t\r]+/).filter((word) => word !== "");
  const program = (word: string | undefined) => (word === undefined ? "" : word.slice(word.lastIndexOf("/") + 1));
  let at = 0;
  if (program(words[0]) === "env") {
    at = 1;
    // `env`'s own options and the variables it sets come before the program it runs.
    while (at < words.length && (words[at]!.startsWith("-") || words[at]!.includes("="))) at += 1;
  }
  return SHELLS.has(program(words[at]));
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

/** `sha256:<hex>` of bytes already read. */
export function sha256(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * The sha256 of bytes already in memory, by the rule `hashRegularFile` applies to a file: text with
 * CRLF read as LF, and anything with a NUL byte in it, or that a shell runs (`runByShell`, by
 * `path` and the bytes' `#!` line), as its bytes. For content that never touches the disk, such as
 * a blob read out of git or an entry read out of an archive, so a plugin hashes the same whether it
 * was checked out on Windows or Linux and however it was fetched. `path` is the file's, in the
 * plugin: every reader of a pin hashes with the one its pin was hashed with.
 */
export function hashContent(bytes: Buffer, path: string): string {
  if (bytes.includes(0) || runByShell(path, bytes)) return sha256(bytes);
  const text = new TextHash();
  text.update(bytes);
  return text.crlf ? text.digest() : sha256(bytes);
}
