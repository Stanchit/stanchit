/**
 * Whether a git URL may be fetched, judged on the host git will connect to.
 *
 * The URL comes from a pull request or a marketplace, and `check` fetches it from CI, so its host is
 * held to the rule a download is (`forbiddenHost`). The host has to be read as git reads it, and not
 * only as `new URL` does, because they differ:
 * - `new URL` is the WHATWG parser. It reads a backslash in an `http:` URL as a slash, so
 *   `http://a\@127.0.0.1/` has the host `a` to it and `127.0.0.1` to curl, which git hands the URL
 *   to. It reads the last `@` as the end of the userinfo, and curl the first.
 * - `ssh:` is not a scheme WHATWG knows, so it does no IPv4 parsing there: `127.1`, `2130706433`
 *   and `0x7f000001` are names to it, and addresses to ssh, which reads a host as `inet_aton` does.
 *   Neither form of an ssh address (`ssh://` or `user@host:path`) was read as one.
 * - git decodes an `ssh://` URL before it splits it, so `%2F` in the userinfo ends the host early.
 *
 * So the part before the path may hold only what RFC 3986 allows there, one `@` at most, and no
 * percent sign in the host (none at all for ssh); a host is a name, an IPv6 address in brackets, or
 * a number read as `inet_aton` reads one; and `new URL` must agree that it is allowed too. Git
 * resolves names itself, so a name that resolves to a refused address is not caught here; every
 * literal form is.
 */
import { isIP } from "node:net";
import { forbiddenAddress, forbiddenHost, FORBIDDEN_ADDRESS } from "./http";

/** What may stand before a URL's path, by RFC 3986: unreserved, percent-encoded, sub-delims, `:`, `@` and the brackets of an IPv6 address. */
const AUTHORITY = /^[A-Za-z0-9\-._~%!$&'()*+,;=:@[\]]*$/;
/** A host name, or an address in any spelling `inet_aton` reads, as git and ssh take it. */
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A space, a control character or a backslash, anywhere in a URL: WHATWG drops some and reads the backslash as `/`, and git and curl do neither. */
const unsafe = (url: string): boolean => [...url].some((character) => character.charCodeAt(0) <= 0x20 || character === "\u007f" || character === "\\");
/** `user@host:path`, the form git reads as ssh when there is no `://`. */
const SCP = /^([\w.-]+)@(\[[^\]/]*\]|[^:/[\]]*):/;

/**
 * A host as `inet_aton` reads it, which is how `getaddrinfo`, and so ssh and curl, read a numeric
 * host: one to four parts, each decimal, octal (a leading `0`) or hex (`0x`), the last filling the
 * bytes the others leave. The dotted address, or nothing when it is not a number by those rules.
 */
export function inetAton(host: string): string | undefined {
  const parts = host.split(".");
  if (parts.length > 4) return undefined;
  const values: number[] = [];
  for (const part of parts) {
    if (/^0[xX][0-9a-fA-F]*$/.test(part)) values.push(part.length === 2 ? 0 : Number.parseInt(part.slice(2), 16));
    else if (/^0[0-7]*$/.test(part)) values.push(Number.parseInt(part, 8));
    else if (/^[1-9][0-9]*$/.test(part)) values.push(Number.parseInt(part, 10));
    else return undefined;
  }
  const last = values.pop()!;
  if (values.some((value) => value > 0xff) || last >= 2 ** (8 * (4 - values.length))) return undefined;
  const whole = values.reduce((sum, value, index) => sum + value * 2 ** (8 * (3 - index)), last);
  return [24, 16, 8, 0].map((shift) => Math.floor(whole / 2 ** shift) % 256).join(".");
}

const unreadable = (what: string) => `comes from a git URL ${what}, which git, curl or ssh could read differently than this check does, so it is not fetched`;
const refusedAt = (host: string, address?: string) => `comes from ${host}${address === undefined ? "" : ` (${address} as git, curl and ssh read it)`}, ${FORBIDDEN_ADDRESS}, which is not fetched`;
const notPinnable = (url: string) => `comes from ${url}, a path on one machine rather than a repository anyone can fetch, so it cannot be pinned`;

/** Why a host, as git will connect to it, is refused, or nothing. */
function hostRefusal(host: string): string | undefined {
  if (host === "") return unreadable("with no host");
  const bracketed = /^\[(.*)\]$/.exec(host);
  if (bracketed) {
    const inner = bracketed[1]!;
    if (isIP(inner) !== 6) return unreadable("with brackets around something other than an IPv6 address");
    return forbiddenAddress(inner) ? refusedAt(inner.toLowerCase()) : undefined;
  }
  if (!HOST_NAME.test(host)) return unreadable("whose host is neither a name nor an address");
  const name = host.toLowerCase().replace(/\.+$/, "");
  const address = inetAton(name);
  if (address !== undefined) return forbiddenAddress(address) ? refusedAt(name, address === name ? undefined : address) : undefined;
  // No top-level domain is a number, so a host that ends in one is an address `inet_aton` does not read, and resolves to who knows what.
  if (/^(?:0x[0-9a-f]*|[0-9]+)$/.test(name.split(".").at(-1) ?? "")) return unreadable(`whose host ${name} is a number but not an address`);
  return forbiddenHost(new URL(`ssh://${name}`)) ? refusedAt(name) : undefined;
}

/**
 * Why a git URL is not fetched, as the end of a sentence about the plugin or marketplace it names,
 * or nothing when it may be. `local` lets a `file://` repository through, for tests
 * (`localSourcesAllowed`).
 */
export function gitUrlRefusal(url: string, local: boolean): string | undefined {
  if (url.startsWith("-")) return `names the git URL ${JSON.stringify(url)}, which reads as an option`;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  if (scheme === null) {
    // With no `://`, git reads `user@host:path` as ssh, and anything else as a path on this machine or a form not taken here.
    const scp = SCP.exec(url);
    if (scp === null) return notPinnable(url);
    if (unsafe(url)) return unreadable("with a backslash, a space or a control character in it");
    return hostRefusal(scp[2]!);
  }
  const protocol = scheme[1]!.toLowerCase();
  if (protocol === "file") return local ? undefined : notPinnable(url);
  if (!["https", "http", "ssh"].includes(protocol)) return `comes from ${protocol}: URL, which is not fetched`;
  if (unsafe(url)) return unreadable("with a backslash, a space or a control character in it");

  // git splits an ssh URL at its first slash; curl ends the part before the path at `/`, `?` or `#`.
  const rest = url.slice(scheme[0].length);
  const end = protocol === "ssh" ? rest.indexOf("/") : rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  if (!AUTHORITY.test(authority)) return unreadable("with a character outside RFC 3986 before its path");
  const at = authority.split("@");
  if (at.length > 2) return unreadable("with more than one @ before its path");
  if (protocol === "ssh" && authority.includes("%")) return unreadable("with a percent sign before its path (git decodes an ssh URL before it finds the host)");
  const hostPort = /^(\[[^\]]*\]|[^:[\]]*)(?::[0-9]*)?$/.exec(at.at(-1)!);
  if (hostPort === null) return unreadable("whose host and port are not a host and a number");
  const host = hostPort[1]!;
  if (host.includes("%")) return unreadable("with a percent sign in its host");
  const refused = hostRefusal(host);
  if (refused !== undefined) return refused;

  // And as `new URL` reads it, which is how the lock records it.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return unreadable("that does not parse as a URL");
  }
  return forbiddenHost(parsed) ? refusedAt(parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase()) : undefined;
}
