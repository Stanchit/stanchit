/**
 * A server's identity in a control plane's catalogue, from how it is reached.
 *
 * The control plane keys every server it holds a decision for by this, and works it out itself
 * from what a collector sends: a machine that could choose its own key could present an
 * unreviewed server under an approved one's identity. The CLI needs the same key on the machine
 * only to look a server up in the list the control plane sent it (`stanchit hook`), so this is a
 * port of the server half of the control plane's `identify()` (`server/src/ingest/identity.ts`),
 * line for line, and both sides test it against the same cases. A change here is a change there.
 *
 * The key ignores the version. `npx foo@1.2.3` and `npx foo@1.2.4` are one server in the
 * catalogue: the version moving is the drift the product reports, which it cannot report if a new
 * version looks like a different server nobody approved.
 *
 * The control plane keys a transport after `redactTransport`, so a caller with a transport from a
 * config applies that first, as `lockTransport` already has for one it wrote.
 */
import type { LockedHttpTransport, LockedStdioTransport, LockedTransport } from "./types";

export interface ServerIdentity {
  transport: LockedTransport["type"];
  /** What a decision and a pin are attached to. */
  key: string;
  /** What a person reads for it. */
  label: string;
}

/** `-y`, `--yes` and friends select no package and only add noise to the key. */
const RUNNER_FLAGS = new Set(["-y", "--yes", "-q", "--quiet", "--silent", "-s"]);

/**
 * Strips a version from a package spec, leaving a scope's leading `@` alone, in each ecosystem's
 * spelling: `foo@2.2.1` for npm and uv, `foo==2.2.1` for PyPI, `image@sha256:...` for an image.
 */
export function stripVersion(arg: string): string {
  // An image by digest. A tag before it is kept: a tag names which image, a digest only which build.
  const digest = /^(.+?)@sha256:[a-f0-9]{64}$/.exec(arg);
  if (digest) return digest[1] as string;

  // PyPI's operators, after a distribution name and any extras: `fetch==1.0`, `fetch[cli]>=2`.
  const pypi = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[^\]]*\])?)\s*(?:===?|~=|>=|<=|!=|<|>)\s*[^\s:/@]+$/.exec(arg);
  if (pypi) return pypi[1] as string;

  const at = arg.lastIndexOf("@");
  if (at <= 0) return arg;
  const suffix = arg.slice(at + 1);
  // A version, a range, a tag or a digest: anything that is not a path separator.
  return /^[0-9a-zA-Z.*^~><=|\- +]*$/.test(suffix) && !suffix.includes("/") ? arg.slice(0, at) : arg;
}

/* Directory names that say where a file sits in a build, not what it is, and filenames every package shares. */
const GENERIC_DIRS = new Set(["dist", "build", "lib", "libs", "out", "src", "bin", ".bin", "esm", "cjs", "app"]);
const GENERIC_FILES = new Set(["index.js", "index.mjs", "index.cjs", "main.js", "server.js", "cli.js", "app.js", "index.ts", "server.ts"]);

/**
 * A package spec reads as itself; a path reads as the most informative thing in it: under
 * `node_modules` the package's name (a scoped one whole), else the last segment that is not a
 * build folder or a filename every package shares. Never the server's own `serverInfo.name`, which
 * would let one server present itself under another's name.
 */
function displayName(spec: string): string {
  if (!spec.includes("/") || spec.startsWith("@")) return spec;
  const segments = spec.split("/").filter(Boolean);

  const installed = segments.lastIndexOf("node_modules");
  if (installed >= 0 && segments.length > installed + 1) {
    const first = segments[installed + 1] as string;
    const scoped = first.startsWith("@") && segments.length > installed + 2;
    return scoped ? `${first}/${segments[installed + 2]}` : first;
  }

  const file = segments[segments.length - 1] as string;
  if (!GENERIC_FILES.has(file.toLowerCase())) return file;

  // A checkout rather than an install: the nearest directory that names something.
  for (let i = segments.length - 2; i >= 0; i--) {
    const segment = segments[i] as string;
    if (!GENERIC_DIRS.has(segment.toLowerCase())) return `${segment}/${file}`;
  }
  return file;
}

function stdioKey(transport: LockedStdioTransport): { key: string; label: string } {
  const args = (transport.args ?? []).filter((arg) => !RUNNER_FLAGS.has(arg)).map(stripVersion);
  // The first non-flag argument is the package a runner was asked to fetch; for a direct binary
  // there is none and the command alone identifies it.
  const packageSpec = args.find((arg) => !arg.startsWith("-"));
  const label = packageSpec === undefined ? transport.command : displayName(packageSpec);
  return { key: `stdio:${transport.command}:${args.join(" ")}`.trimEnd(), label };
}

function httpKey(transport: LockedHttpTransport): { key: string; label: string } {
  // The lock has already removed the query string; a trailing slash is not a different server.
  const url = new URL(transport.url);
  const path = url.pathname.replace(/\/+$/, "");
  return { key: `${transport.type}:${url.origin}${path}`, label: `${url.host}${path}` };
}

/** The catalogue identity of a server reached by `transport`. Throws, as `new URL` does, for a remote server's address that does not parse. */
export function serverIdentity(transport: LockedTransport): ServerIdentity {
  const { key, label } = transport.type === "stdio" ? stdioKey(transport) : httpKey(transport);
  return { transport: transport.type, key, label };
}
