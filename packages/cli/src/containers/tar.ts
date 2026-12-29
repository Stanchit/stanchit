/**
 * Writing a tar by hand: ustar, with POSIX extended headers for a name that does not fit, for what
 * is put into a Docker volume. A plugin's files (`plugins/sandbox.ts`) and the project's
 * (`containers/project.ts`) both go that way, and nothing is written to this machine's disk.
 *
 * Every entry is owned by root and dated 1 January 2000, so what runs depends only on content.
 */
const BLOCK = 512;
const MTIME = 946_684_800;

/** Readable and runnable by anybody, writable by nobody: what a file or folder is written as unless told otherwise. */
const READ_ONLY = 0o555;

/** What an entry is: a file, a symbolic link, a folder. */
export type TarType = "0" | "2" | "5";

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function ascii(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text);
}

function header(name: string, type: TarType | "x", size: number, linkname: string, mode: number): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, "utf8");
  block.write(octal(type === "2" ? 0o777 : type === "x" ? 0o644 : mode, 8), 100, "ascii");
  block.write(octal(0, 8), 108, "ascii");
  block.write(octal(0, 8), 116, "ascii");
  block.write(octal(size, 12), 124, "ascii");
  block.write(octal(MTIME, 12), 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(type, 156, "ascii");
  block.write(linkname, 157, 100, "utf8");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  block.write("root", 265, "ascii");
  block.write("root", 297, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

/** What follows a body of `size` bytes, to the end of its last block. */
export function tarPadding(size: number): Buffer {
  const rest = size % BLOCK;
  return Buffer.alloc(rest === 0 ? 0 : BLOCK - rest);
}

/** One POSIX extended record: its own length, counted with the digits that say it. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body, "utf8");
  let length = bodyLength + 1;
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength;
  return `${length}${body}`;
}

/**
 * The headers of one entry, for a body of `size` bytes that follows them: an extended header first
 * when its name or its link's target does not fit the ustar fields.
 */
export function tarHeaders(name: string, type: TarType, options: { size?: number; linkname?: string; mode?: number } = {}): Buffer {
  const { size = 0, linkname = "", mode = READ_ONLY } = options;
  const blocks: Buffer[] = [];
  const long = Buffer.byteLength(name, "utf8") > 100 || !ascii(name);
  const longLink = Buffer.byteLength(linkname, "utf8") > 100 || !ascii(linkname);
  if (long || longLink) {
    const records = Buffer.from(`${long ? paxRecord("path", name) : ""}${longLink ? paxRecord("linkpath", linkname) : ""}`, "utf8");
    blocks.push(header("././@PaxHeader", "x", records.length, "", READ_ONLY), records, tarPadding(records.length));
  }
  blocks.push(header(long ? name.replace(/[^\x20-\x7e]/g, "_").slice(-100) : name, type, size, longLink ? "" : linkname, mode));
  return Buffer.concat(blocks);
}

/** One whole entry: its headers, its body and the padding after it. */
export function tarEntry(name: string, type: TarType, body: Buffer = Buffer.alloc(0), linkname = ""): Buffer {
  return Buffer.concat([tarHeaders(name, type, { size: body.length, linkname }), body, tarPadding(body.length)]);
}

/** What ends an archive. */
export function tarEnd(): Buffer {
  return Buffer.alloc(BLOCK * 2);
}
