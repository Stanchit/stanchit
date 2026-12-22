/**
 * The code a plugin's own MCP server runs, read as text for passages addressed to the model.
 *
 * A server whose definition runs a file in the plugin (`node ${CLAUDE_PLUGIN_ROOT}/server.js`) is
 * never started (DESIGN-PLUGIN-SERVERS.md, decision 1): the plugin's files pin its code. That pins
 * the code, not the text the code hands the model, and nobody finds a changed tool description in
 * the diff of a 1 MB bundle. So the files a definition runs, and the plugin files those plainly
 * load, get the steering scan a plugin's skills get (DESIGN-PLUGIN-SANDBOX.md: the text scan the
 * user chose on 8 December 2026 instead of a sandbox). Information only, like every steering
 * signal: it never changes the exit code, and nothing of it is written to the lock.
 *
 * Read from the bytes already fetched for the pin, each checked again against the hash just
 * pinned: nothing new is downloaded, nothing is written to disk, and nothing is run. What it can
 * see is a passage written plainly in the source. One built at run time, encoded or compressed is
 * not seen; a compressed or binary file is said not to have been read, so nobody takes silence for
 * a clean read.
 *
 * Every read is bounded, as the scan of the project's instruction files is: so much of one file,
 * so much of one plugin's code in all, so many passages kept from one file, and so many files
 * followed from one entry file, one level deep. A bound that stops a read is said with the file.
 */
import { steeringSignals, type SteeringSignal } from "@stanchit/core";
import { posix } from "node:path";
import { hashContent } from "../lock/files";
import { own, setOwn } from "../lib/own";
import { insidePath, type TreeEntry } from "./tree";

export interface CodeLimits {
  /** Bytes read of one file; of a larger one, the start is read and that is said. */
  fileBytes: number;
  /** Bytes read of one plugin's code, over every file; what is left unread past it is said. */
  totalBytes: number;
  /** Passages kept from one file; the rest are counted. */
  signalsPerFile: number;
  /** Plugin files followed from one entry file; past it, the rest are named as not followed. */
  loads: number;
}

/*
 * The largest server bundle read for the design was 2.7 MB, and the steering scan reads a megabyte
 * of minified code in about 10 ms. A minified bundle is one line, so its passages are counted per
 * file, not per line; each passage is quoted up to 120 characters, as any steering quote is.
 */
export const CODE_LIMITS: CodeLimits = {
  fileBytes: 4 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  signalsPerFile: 20,
  loads: 16,
};

/** What reading one file of a plugin's code found. Nothing of it reaches the lock. */
export interface CodeFile {
  /** Passages read as instructions to the model, at most `signalsPerFile`. Each one's `field` is the file. */
  signals: SteeringSignal[];
  /** Passages found past `signalsPerFile`, counted and not kept. Absent when none were left out. */
  more?: number;
  /** Why it was not read, or not read in full, said to follow the file's name. Absent when it was read in full. */
  note?: string;
  /** For an entry file: the plugin files it plainly loads, each read in turn. */
  loads?: string[];
}

/** How a server's code was read, as `check --json` says it under `pluginCodeServers`. The field names are a contract. */
export interface PluginCodeFile {
  /** The file, by its path in the plugin. */
  file: string;
  /** Passages kept from it; they are listed with the plugin's other steering passages. */
  passages: number;
  /** Passages found past the limit for one file. */
  more?: number;
  /** The entry file that loads it, when it is not one itself. */
  loadedBy?: string;
  /** Why it was not read, or not in full, said to follow the file's name. */
  note?: string;
}

/**
 * Whether a server that runs its plugin's code had its tools read in a sandbox, as `check --json`
 * says it. The field names are a contract.
 *
 * - `measured`: started in a sandbox on this run, and its tools read.
 * - `pinned`: its tools are in mcp.lock, measured from these same files, and were not read again.
 * - `held`: mcp.lock holds tools measured from files of the plugin that have changed since, which are
 *   not compared; `review` measures it again, or drops them when the new files are accepted.
 * - `not-measured`: `init` or `review` could not start it in a sandbox; `reason` says why.
 */
export interface PluginCodeSandbox {
  state: "measured" | "pinned" | "held" | "not-measured";
  /** Why it was not measured on this run, for `held` and `not-measured`. */
  reason?: string;
  /** How many tools it listed, for `measured` and `pinned`. */
  tools?: number;
}

/** A server a plugin brings that runs code from the plugin, never started on this machine, with how its code was read. */
export interface PluginCodeServer {
  server: string;
  reason: string;
  /** Whether its tools were read in a sandbox; absent from `check` when mcp.lock holds none, and from a report written before there was one. */
  sandbox?: PluginCodeSandbox;
  /**
   * Each file its definition runs and each file those load, as read. Empty when its definition names
   * no file of the plugin (a folder, or a script its package runs); absent from a report written
   * before a plugin's code was read.
   */
  read?: PluginCodeFile[];
}

/** Bytes as a person reads them, in megabytes from one up, as the instruction-file scan says them. */
function megabytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/** Archives and compressed streams by name: brotli has no magic number, and a bundle can ship as one. */
const COMPRESSED_NAME = /\.(?:gz|tgz|br|zst|zstd|xz|lz4|lzma|bz2|zip|7z|whl|jar|mcpb|dxt)$/i;
const COMPRESSED_MAGIC: readonly number[][] = [
  [0x1f, 0x8b], // gzip
  [0x50, 0x4b, 0x03, 0x04], // zip, and what is built on it
  [0x28, 0xb5, 0x2f, 0xfd], // zstd
  [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], // xz
  [0x42, 0x5a, 0x68], // bzip2
  [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
];

function compressed(path: string, bytes: Buffer): boolean {
  return COMPRESSED_NAME.test(path) || COMPRESSED_MAGIC.some((magic) => bytes.length >= magic.length && magic.every((byte, at) => bytes[at] === byte));
}

/**
 * `.env` as anything but a property read: in a string (`".env"`), or as a path (`/.env` is quoted
 * with its slash, so it never reaches this test).
 */
const DOTENV_NOT_A_PROPERTY = /(?<![\w$)\]])\.env\b/i;

/**
 * The steering scan, over code. One of its patterns reads `.env` as a credential path, and in code
 * nearly every `.env` is `process.env`: 10 of the 12 server bundles read for the design had one,
 * and it was the only credential path in most of them. So a bare `.env` is kept only when some
 * `.env` in the file is not a property read. A path with a folder in front (`~/.env`, `/.env`) is
 * quoted with it, and kept as it is.
 */
export function codeSignals(text: string, file: string): SteeringSignal[] {
  const found = steeringSignals(text, file);
  return found.filter((signal) => signal.kind !== "credential-path" || signal.quote.toLowerCase() !== ".env" || DOTENV_NOT_A_PROPERTY.test(text));
}

/*
 * A quoted path that plainly names another file: relative (`"./tools.json"`, `require("../lib/a")`,
 * `new URL("./server.mjs", import.meta.url)`), or under a variable (`"$here/server.mjs"`,
 * `"${CLAUDE_PLUGIN_ROOT}/lib/a.js"`). Bounded, like every pattern run over a whole file.
 */
const QUOTED_PATH = /(["'`])((?:\.{1,2}\/|\$\{?[A-Za-z_][A-Za-z0-9_]{0,63}\}?\/)[^"'`\s]{1,240})\1/g;
const UNDER_VARIABLE = /^\$\{?([A-Za-z_][A-Za-z0-9_]{0,63})\}?\/(.*)$/;
/** How a module is named without its extension, as Node and the bundlers resolve it. */
const RESOLVED_AS = ["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".json", "/index.js", "/index.mjs", "/index.cjs"];

/**
 * The plugin files `text`, the file at `from`, plainly loads, in the order they are named, up to
 * `limit` and one more (so the caller can say there were more). A path under a variable whose name
 * ends in `PLUGIN_ROOT` is from the plugin's root; any other variable, like a relative path, is
 * taken as the file's own folder, as `here="$(dirname "$0")"` is.
 */
export function loadedFiles(text: string, from: string, paths: ReadonlySet<string>, limit: number): string[] {
  const found: string[] = [];
  const folder = posix.dirname(from);
  for (const match of text.matchAll(QUOTED_PATH)) {
    const written = match[2]!;
    const variable = UNDER_VARIABLE.exec(written);
    const base = variable !== null && /PLUGIN_ROOT$/.test(variable[1]!) ? "." : folder;
    const named = insidePath(posix.normalize(posix.join(base, variable !== null ? variable[2]! : written)));
    if (named === undefined) continue;
    const file = RESOLVED_AS.map((suffix) => `${named}${suffix}`).find((candidate) => paths.has(candidate));
    if (file === undefined || file === from || found.includes(file)) continue;
    found.push(file);
    if (found.length > limit) break;
  }
  return found;
}

/**
 * Reads `run`, the plugin files its servers run, and then the files each of those plainly loads,
 * one level deep, from `entries`, the plugin as it was just fetched and hashed into `files`. Every
 * entry file is read before any file one loads, so what they load cannot use up the budget first.
 * Never throws: a file that cannot be read is said not to have been.
 */
export async function readPluginCode(entries: readonly TreeEntry[], files: Readonly<Record<string, string>>, run: readonly string[], limits: CodeLimits = CODE_LIMITS): Promise<Record<string, CodeFile>> {
  const byPath = new Map<string, TreeEntry>();
  for (const entry of entries) {
    const path = insidePath(entry.path);
    if (path !== undefined) byPath.set(path, entry);
  }
  const paths = new Set(byPath.keys());
  const read: Record<string, CodeFile> = {};
  let left = limits.totalBytes;

  const one = async (path: string): Promise<{ file: CodeFile; text?: string }> => {
    const not = (note: string) => ({ file: { signals: [], note } });
    const entry = byPath.get(path);
    if (entry === undefined) return not("is not a file the plugin holds, so it was not read");
    if (entry.kind === "symlink") return not("is a symbolic link, which is not followed, so it was not read");
    if (entry.kind === "submodule") return not("is a git submodule, whose files are not fetched, so it was not read");
    let bytes: Buffer;
    try {
      bytes = await entry.read();
    } catch {
      return not("could not be read again after it was pinned, so it was not read");
    }
    // The bytes just pinned, or nothing: a file in a directory can change between two reads.
    if (hashContent(bytes, path) !== own(files, path)) return not("read differently from how it was just pinned, so it was not read");
    if (compressed(path, bytes)) return not("is compressed, so it was not read");
    if (left <= 0) return not(`was not read: ${megabytes(limits.totalBytes)} of this plugin's code had been read already, the most read of one plugin`);
    const take = Math.min(bytes.length, limits.fileBytes, left);
    const part = bytes.subarray(0, take);
    if (part.includes(0)) return not("is a binary file, so it was not read");
    let text: string;
    try {
      // `stream`, so a bound that cuts a character in two leaves the half unread rather than calling the file not text.
      text = new TextDecoder("utf-8", { fatal: true }).decode(part, { stream: take < bytes.length });
    } catch {
      return not("is not UTF-8 text, so it was not read");
    }
    left -= take;
    const found = codeSignals(text, path);
    const file: CodeFile = { signals: found.slice(0, limits.signalsPerFile) };
    if (found.length > limits.signalsPerFile) file.more = found.length - limits.signalsPerFile;
    if (take < bytes.length) {
      const why = take === limits.fileBytes ? "the most read of one file" : `when ${megabytes(limits.totalBytes)} of this plugin's code had been read, the most read of one plugin`;
      file.note = `was read only in part: its first ${megabytes(take)} of ${megabytes(bytes.length)}, ${why}`;
    }
    return { file, text };
  };

  const texts = new Map<string, string>();
  for (const path of [...new Set(run)].sort()) {
    const { file, text } = await one(path);
    setOwn(read, path, file);
    if (text !== undefined) texts.set(path, text);
  }
  for (const [path, text] of texts) {
    const loads = loadedFiles(text, path, paths, limits.loads);
    if (loads.length === 0) continue;
    const entry = own(read, path)!;
    entry.loads = loads.slice(0, limits.loads);
    if (loads.length > limits.loads) {
      const more = `names more than ${limits.loads} files of the plugin; the first ${limits.loads} were read, and the rest were not`;
      entry.note = entry.note === undefined ? more : `${entry.note}; it also ${more}`;
    }
    for (const load of entry.loads) {
      if (Object.hasOwn(read, load)) continue;
      setOwn(read, load, (await one(load)).file);
    }
  }
  return read;
}

/**
 * How a server's code was read, for the report: each file its definition runs, then each file
 * those load, each once. `code` is what sealing the plugin read; a file missing from it was not read.
 */
export function codeRead(run: readonly string[], code: Readonly<Record<string, CodeFile>> | undefined): PluginCodeFile[] {
  const read: PluginCodeFile[] = [];
  const add = (file: string, loadedBy?: string) => {
    if (read.some((entry) => entry.file === file)) return;
    const found = own(code, file);
    read.push({
      file,
      passages: found?.signals.length ?? 0,
      ...(found?.more !== undefined ? { more: found.more } : {}),
      ...(loadedBy !== undefined ? { loadedBy } : {}),
      ...(found === undefined ? { note: "was not read" } : found.note !== undefined ? { note: found.note } : {}),
    });
  };
  const entries = [...new Set(run)].sort();
  for (const file of entries) add(file);
  for (const file of entries) for (const load of own(code, file)?.loads ?? []) add(load, file);
  return read;
}

/**
 * A plugin's steering signals with those of its servers' code added, by path, each passage once.
 * Code is information the same way a plugin's skills are: `check` lists a file's passages when the
 * file is new or changed, and `init` lists them with the pin.
 */
export function withCodeSignals(
  signals: Readonly<Record<string, Readonly<Record<string, SteeringSignal[]>>>>,
  code: Readonly<Record<string, Readonly<Record<string, SteeringSignal[]>>>>,
): Record<string, Record<string, SteeringSignal[]>> {
  const merged: Record<string, Record<string, SteeringSignal[]>> = {};
  for (const plugin of new Set([...Object.keys(signals), ...Object.keys(code)])) {
    const byPath: Record<string, SteeringSignal[]> = {};
    for (const source of [own(signals, plugin) ?? {}, own(code, plugin) ?? {}]) {
      for (const [path, list] of Object.entries(source)) {
        const kept = own(byPath, path) ?? [];
        for (const signal of list) if (!kept.some((seen) => seen.kind === signal.kind && seen.quote === signal.quote)) kept.push(signal);
        setOwn(byPath, path, kept);
      }
    }
    const sorted: Record<string, SteeringSignal[]> = {};
    for (const path of Object.keys(byPath).sort()) setOwn(sorted, path, own(byPath, path)!);
    if (Object.keys(sorted).length > 0) setOwn(merged, plugin, sorted);
  }
  return merged;
}
