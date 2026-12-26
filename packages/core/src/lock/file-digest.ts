/**
 * The digest a file is pinned by, from its bytes: the rule every reader of a pin hashes with.
 *
 * Moved here from the CLI's \`lock/files.ts\` so the control plane, reading a repository's committed
 * files out of git, gives the same digest the collector gives for the same file on disk.
 */
import { createHash } from "node:crypto";

const CR = 0x0d;
const LF = 0x0a;

/**
 * A text file's sha256 with each CRLF read as LF, fed as the file streams past. A CR at the end of
 * one chunk waits to see whether the next starts with LF.
 */
export class TextHash {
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
export const SHEBANG_BYTES = 256;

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
