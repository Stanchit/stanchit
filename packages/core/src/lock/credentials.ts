/**
 * Credentials a config writes literally, found so the lock can leave them out.
 *
 * Environment and header values were never written to the lock, only their names, and a URL
 * loses its query string and its user:password. That covered every place a credential belongs.
 * It did not cover the places configs actually put them: `--api-key sk-...` in `args`,
 * `-e GITHUB_TOKEN=ghp_...` in a `docker run`, a connection string with a password, a token as a
 * segment of a hosted server's URL. The lock is the file the README tells you to commit, and the
 * reading `push` sends is the same data, so each of those went into git and over the wire.
 *
 * A credential is replaced, not hashed. A rotated key is not a change to what a server can do,
 * so there is nothing for drift to see in it, and a hash of a short password is something a
 * dictionary can be run against. This matches what already happens to an `env` value.
 *
 * Detection errs toward leaving a value alone, except where a name has already said what the
 * value is. A false positive hides a real change to how a server is started, which is the thing
 * the lock exists to show, so a value is only replaced when its name says it is a credential, its
 * issuer's format does, or it is too random to be anything else. But once a flag or a key is named
 * for a credential, its value is replaced unless it is plainly something else: a path, an
 * address, a placeholder. Reading it the other way round -- keep anything that might be a path --
 * kept every AWS secret key with a `/` in it, which is most of them. A `${VAR}` placeholder is
 * never touched: that is how a config is supposed to do this.
 */

/** What a credential is replaced with. Plain ASCII, so it survives a URL path unescaped. */
export const REDACTED = "REDACTED";

/**
 * Whether a name says its value is a credential: a flag (`--github-token`, `--key`), an
 * environment assignment (`GITHUB_PAT=`, `DD_API_KEY_SECONDARY=`), a JSON key (`braveApiKey`), a
 * query or connection-string parameter (`api_key=`, `Password=`).
 *
 * Read as words, camelCase split, so the credential word can sit anywhere in the name. It was a
 * suffix match, which missed `--key`, `GITHUB_PAT`, `braveApiKey` and every name with a word after
 * the credential one. A name whose last word says it holds something *about* a credential (where
 * it is, what kind it is) is left alone: `--token-file`, `--key-id`, `--auth-type`, `--max-tokens`.
 */
const CREDENTIAL_WORDS = new Set([
  "key", "apikey", "token", "secret", "password", "passwd", "pwd", "pass", "pat", "auth", "bearer",
  "credential", "credentials", "privatekey", "accesskey", "clientsecret", "sig", "signature", "jwt", "cookie",
  "authorization", "passphrase",
]);
/*
 * One word that runs another word into a credential word, as lower-case names do: `apitoken`,
 * `authtoken`, `accesstoken`, `secretkey`, `dbpassword`. Matched only at the end of the word, and
 * only for these. As substrings they are everywhere: `token` in `tokenizer`, `key` in `keyboard`,
 * `pass` in `passthrough`, `pat` in `pattern`.
 */
const CREDENTIAL_ENDING = /(?:token|secret|password|passwd|passphrase|apikey|accesskey|privatekey|secretkey|signingkey)$/;
const DESCRIBES_IT = new Set([
  "file", "path", "dir", "directory", "url", "uri", "endpoint", "host", "type", "mode", "method", "header",
  "name", "id", "env", "var", "length", "limit", "count", "max", "min", "size", "timeout", "ttl", "format",
  "prefix", "location", "store", "provider", "region", "scope", "scopes", "version", "algorithm", "kind", "expiry",
]);

function nameWords(name: string): string[] {
  return name
    .replace(/^-+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isCredentialName(name: string): boolean {
  const words = nameWords(name);
  const last = words[words.length - 1];
  if (last === undefined || DESCRIBES_IT.has(last) || words[0] === "no") return false;
  return words.some((word) => CREDENTIAL_WORDS.has(word) || CREDENTIAL_ENDING.test(word));
}

/** Headers that carry a credential whatever their value looks like. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

/**
 * Formats a credential has wherever it appears, because its issuer made it recognisable on
 * purpose (so leaked ones can be found). Each is specific enough not to match a package name.
 */
const ISSUER_FORMATS: RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g, // OpenAI
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

/** A value written as a placeholder for the client to fill in, which is the safe way to do this. */
const PLACEHOLDER = /\$\{|^\$[A-Za-z_]/;
/** A value that is a placeholder and nothing else, so there is nothing beside it to look at. */
const ONLY_PLACEHOLDER = /^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * A token with no issuer format: long, URL-safe, mixing upper case, lower case and digits, and
 * switching between them constantly.
 *
 * Requiring all three classes leaves out UUIDs, hex digests and commit hashes, which are lower
 * case and far more often an identifier than a secret. Requiring the switching leaves out long
 * names: `AnthropicClaudeDesktopExtension2025` has every class but changes class six times in
 * thirty-five characters, where a random token changes on most of them.
 */
function looksRandom(value: string): boolean {
  if (value.length < 32 || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) return false;
  return classSwitches(value) >= value.length / 3;
}

/** How many times a value changes between lower case, upper case, digits and anything else, from one character to the next. */
function classSwitches(value: string): number {
  const kind = (character: string) => (/[a-z]/.test(character) ? 0 : /[A-Z]/.test(character) ? 1 : /[0-9]/.test(character) ? 2 : 3);
  let switches = 0;
  for (let index = 1; index < value.length; index += 1) {
    if (kind(value[index] ?? "") !== kind(value[index - 1] ?? "")) switches += 1;
  }
  return switches;
}

/**
 * A key where an address puts one, in a path segment or as its user: sixteen characters or more of
 * letters and digits, with both.
 *
 * looksRandom asks for 32 characters and all three classes, which is right for a value with no
 * name and no place to say what it is. An address is such a place. Package indexes and hosted
 * servers put a key in the path at 16 to 31 characters (a Cloudsmith entitlement token is 16), in
 * one case or both, and a lone user is a forge's or an index's token as often as a login; each of
 * those was kept, in `args`, a remote `url` and a recorded `PIP_INDEX_URL`. Found in an audit.
 *
 * What it must leave alone is a name or a version, and those are words and numbers joined by `-`,
 * `_` or `.` (`release-2026-12-01`, `manylinux2014_x86_64`, `pkg-1.2.3.tgz`). A dot is never in a
 * key here. One with a `-` or `_` counts only when, those left out, it switches between upper case,
 * lower case and digits on a third of its characters, as a random string does and a run of words
 * and numbers does not.
 */
function keyLike(value: string): boolean {
  if (value.length < 16 || !/^[A-Za-z0-9_-]+$/.test(value) || !/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (/^[A-Za-z0-9]+$/.test(value)) return true;
  const alphanumeric = value.replace(/[-_]/g, "");
  return classSwitches(alphanumeric) >= alphanumeric.length / 3;
}

/** `decodeURIComponent`, for a check: a malformed escape is just text. */
function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Where a credential is kept rather than the credential: an absolute or explicitly relative path
 * (`/run/secrets/token`, `./token.txt`, `~/.config/x`, `C:\keys\x`), or a dotfile by its usual
 * lower-case name (`.env`).
 *
 * Not every value that starts with `.`, `/` or `~`, which is what this used to accept: a password
 * of `.S3cret` or `~S3cret` was kept as a path. Nor one with base64's `+` or `=` in it, which a
 * path almost never has and a key that happens to start with `/` usually does.
 */
function isPath(value: string): boolean {
  if (/[+=]/.test(value)) return false;
  return /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|~(?:[a-z_][a-z0-9_-]*)?(?:[\\/]|$)|[A-Za-z]:[\\/]|\.[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$)/.test(value);
}

/**
 * An address rather than a secret: a URL whose authority names a host (a dot, a port, an IPv6
 * literal, `localhost`) or that goes on to a path (`file:///...`, `op://vault/item/field`). What it
 * carries -- userinfo, a credential parameter, a key in the path -- is still taken out, by
 * redactUrl. `xoxz://S3cret` names nothing, and is read like any other value.
 */
function isAddress(value: string): boolean {
  const parts = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)(.*)$/is.exec(value);
  if (!parts) return false;
  const authority = parts[1] ?? "";
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return /[.:[]/.test(host) || host.toLowerCase() === "localhost" || /^\/./.test(parts[2] ?? "");
}

/** A value worth replacing when its name already says it is a credential. */
function isSecretValue(value: string): boolean {
  if (value === "" || value === REDACTED || PLACEHOLDER.test(value)) return false;
  // A path or an address names where the secret lives, not the secret: `--token-file`-style use.
  return !isPath(value) && !isAddress(value);
}

/** Replaces each issuer-formatted credential inside a value, leaving the rest of it readable. */
function redactFormats(value: string, replacement = REDACTED): string {
  let out = value;
  for (const format of ISSUER_FORMATS) out = out.replace(format, replacement);
  return out;
}

/**
 * Every credential in an issuer's format taken out of free text, for text this tool did not
 * write: a failure reason quoting a server, which can hold a token no config handed over.
 */
export function redactIssuerFormats(text: string, replacement = REDACTED): string {
  return redactFormats(text, replacement);
}

/*
 * Hosts that serve code from a path naming what it is: a commit (`/acme/server/1f2e...4c/main.ts`),
 * a gist, a tarball of a ref. The long hex segment there is the version being run, not a key, and
 * replacing it made a launcher that swapped one commit for another compare clean. Credentials on
 * these hosts travel in the query or the userinfo, which are still redacted, as is any segment in
 * an issuer's credential format.
 */
const CODE_HOSTS = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "codeload.github.com",
  "gist.github.com",
  "gist.githubusercontent.com",
  "api.github.com",
  "gitlab.com",
  "bitbucket.org",
  "cdn.jsdelivr.net",
  "esm.sh",
  "deno.land",
]);

/** Whether an address's host, as `host[:port]`, is one of CODE_HOSTS. */
function isCodeHost(host: string): boolean {
  return CODE_HOSTS.has(hostName(host));
}

/**
 * How redactPath reads the path of an address, by its scheme (`https`, `file:`, any case) and its
 * `host[:port]`: whether it is on a code host, and whether it is a path on a disk.
 */
export function pathOptions(scheme: string, host: string): PathOptions {
  return { contentAddressed: isCodeHost(host), onDisk: /^file:?(?:\/\/)?$/i.test(scheme) };
}

/** A login name, as an address's userinfo carries one: `git@`, `alice@`, `postgres:`. */
const LOGIN = /^[a-z_][a-z0-9._-]{0,31}$/;

/*
 * User names a forge, a registry or a protocol writes into an address on purpose, which say how
 * the credential is to be read and are never the credential: `git@` over SSH, GitLab's `oauth2:`
 * and `gitlab-ci-token:`, GitHub's `x-access-token:` and `x-oauth-basic`, Bitbucket's
 * `x-token-auth:`, CodeArtifact's `aws:`, PyPI's `__token__:`, and FTP's `anonymous` and `ftp`.
 */
const KNOWN_LOGINS = new Set(["git", "oauth2", "gitlab-ci-token", "x-access-token", "x-oauth-basic", "x-token-auth", "aws", "__token__", "anonymous", "ftp"]);

/*
 * Schemes whose user is always a login, because the protocol takes no key in its place: SSH, and
 * the databases, whose password follows a `:` (`postgres://app@db/app`). Over HTTP, AMQP and Redis
 * a lone user is a key as often as not.
 */
const LOGIN_SCHEMES = new Set(["ssh", "git+ssh", "ssh+git", "sftp", "postgres", "postgresql", "mysql", "mariadb", "mongodb", "mongodb+srv", "sqlserver", "mssql", "cockroachdb", "clickhouse"]);

/** Where a user name was written: the scheme, lower case without its `:`, and the `host[:port]`. */
interface Address {
  scheme: string;
  host: string;
}

/**
 * Whether the user name in an address is itself the credential.
 *
 * Beside a password it is a login (`root:` in `mysql://root:pw@`) and stays, unless it is too
 * random to be one or shaped like a key (GitHub's `<token>:x-oauth-basic@`). On its own it is the
 * credential as often as not: `https://<token>@host/...` is how a forge token goes into a clone
 * URL, a package index's into an index URL, and `amqp://<key>@host` how some brokers take a key.
 * Reading any lower-case name as a login kept a lower-case token there, and half of every
 * 32-character hex key. So alone it stays only when it is a name a service gives out (`git`,
 * `oauth2`), or a plain login where a lone user cannot be the key: on a scheme that takes none
 * there, or on a code host, whose tokens have an issuer's format (`alice@bitbucket.org`).
 */
function secretUser(user: string, withPassword: boolean, address: Address): boolean {
  if (user === "" || user === REDACTED || PLACEHOLDER.test(user)) return false;
  if (withPassword) return looksRandom(user) || keyLike(user);
  if (KNOWN_LOGINS.has(user)) return false;
  if (!LOGIN.test(user) || keyLike(user)) return true;
  return !LOGIN_SCHEMES.has(address.scheme) && !isCodeHost(address.host);
}

/** The userinfo of an address, its password and any user name that is a credential replaced. */
function redactUserinfo(userinfo: string, address: Address): string {
  const colon = userinfo.indexOf(":");
  if (colon < 0) return secretUser(decoded(userinfo), false, address) ? REDACTED : userinfo;
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  const keptUser = secretUser(decoded(user), true, address) ? REDACTED : user;
  const keptPassword = password === "" || PLACEHOLDER.test(decoded(password)) ? password : REDACTED;
  return `${keptUser}:${keptPassword}`;
}

export interface UrlText {
  /** `https://`, as written. */
  scheme: string;
  /** Everything before the `@` that ends the userinfo, when there is one. */
  userinfo?: string;
  /** Host and port, as written. */
  host: string;
  path: string;
  /** With its `?`, or empty. */
  query: string;
  /** With its `#`, or empty. */
  fragment: string;
}

/**
 * A URL taken apart as text, for one a parser should not or cannot read: one holding a
 * placeholder, whose name a parser lower-cases in the host, or one it refuses.
 *
 * The userinfo runs to the last `@` before the path, as a URL parser reads it. Taking it to the
 * first left `http://admin:pw@rest@host/` with `rest` in it. A password with a `/` in it ends the
 * authority early, so `http://user:pa/ss@host/mcp` reads as host `user` on port `pa`; a port that
 * is not a number (nor a placeholder) followed by an `@` later on is read as that case.
 */
export function splitUrl(value: string): UrlText | undefined {
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/is.exec(value);
  if (!parts) return undefined;
  let authority = parts[2] ?? "";
  let path = parts[3] ?? "";
  /*
   * Neither class admits its own opening character, so a match attempt stops at the next `${` or
   * `[` and the whole replace is linear. With `[^}]*` and `[^\]]*`, an authority of `${{${{…` or
   * `[[[…` with no closing brace was scanned to its end from every opening one: quadratic, on text
   * a config writes (found by CodeQL, js/polynomial-redos).
   */
  const bare = authority.replace(/\$\{[^}$]*\}/g, "").replace(/\[[^\][]*\]/g, "");
  if (!authority.includes("@") && /:(?!\d*$)/.test(bare) && path.includes("@")) {
    const at = path.lastIndexOf("@");
    const rest = path.slice(at + 1);
    const slash = rest.indexOf("/");
    const end = slash < 0 ? rest.length : slash;
    authority = `${authority}${path.slice(0, at)}@${rest.slice(0, end)}`;
    path = rest.slice(end);
  }
  const at = authority.lastIndexOf("@");
  return {
    scheme: parts[1] ?? "",
    ...(at >= 0 ? { userinfo: authority.slice(0, at) } : {}),
    host: authority.slice(at + 1),
    path,
    query: parts[4] ?? "",
    fragment: parts[5] ?? "",
  };
}

/** The host name of `host[:port]`, for the code-host list. */
function hostName(host: string): string {
  return host.replace(/:\d*$/, "").toLowerCase();
}

/** redactUrl, as text: the same redaction, and every other character kept as written. */
function redactUrlText(value: string): string {
  const parts = splitUrl(value);
  if (!parts) return redactPairs(value);
  const address = { scheme: parts.scheme.slice(0, -"://".length).toLowerCase(), host: parts.host };
  const userinfo = parts.userinfo === undefined ? "" : `${redactUserinfo(parts.userinfo, address)}@`;
  const path = redactPath(parts.path, pathOptions(parts.scheme, parts.host));
  return `${parts.scheme}${userinfo}${parts.host}${path}${redactPairs(parts.query)}${redactPairs(parts.fragment)}`;
}

/**
 * In a URL inside an argument: the userinfo, credential parameters in the query or fragment, key
 * path segments. A JDBC URL is one behind a `jdbc:` prefix, and is read as one, as text: a URL
 * parser refuses most of them (`jdbc:sqlserver://host:1433;user=...`).
 */
function redactUrl(value: string): string {
  const jdbc = /^(jdbc:)([a-z][a-z0-9+.-]*:\/\/.*)$/is.exec(value);
  if (jdbc) return `${jdbc[1]}${redactUrlText(jdbc[2] ?? "")}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  // A parser lower-cases a placeholder in the host, and refuses some addresses whole; see splitUrl.
  if (value.includes("${")) return redactUrlText(value);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return redactUrlText(value);
  }
  let changed = false;
  if (url.password && !PLACEHOLDER.test(decoded(url.password))) {
    url.password = REDACTED;
    changed = true;
  }
  if (secretUser(decoded(url.username), url.password !== "", { scheme: url.protocol.slice(0, -1).toLowerCase(), host: url.hostname })) {
    url.username = REDACTED;
    changed = true;
  }
  for (const [key, parameter] of [...url.searchParams]) {
    // `?token=abc|sh` in a script is a token and a pipe: the value ends where a shell would end it.
    const end = secretEnd(parameter);
    if (isCredentialName(key) && isSecretValue(parameter.slice(0, end))) {
      url.searchParams.set(key, `${REDACTED}${afterSecret(parameter.slice(end))}`);
      changed = true;
    }
  }
  const path = redactPath(url.pathname, pathOptions(url.protocol, url.hostname));
  if (path !== url.pathname) {
    url.pathname = path;
    changed = true;
  }
  const hash = url.hash ? redactPairs(url.hash) : url.hash;
  if (hash !== url.hash) {
    url.hash = hash;
    changed = true;
  }
  return changed ? url.toString() : value;
}

/**
 * `name=value` pairs inside a larger string whose name is a credential: a query string a URL
 * parser would not take (`jdbc:postgresql://...&password=`), a fragment (`#access_token=`), a
 * connection string (`Server=db;Password=...`), a path parameter (`/mcp;token=...`).
 */
function redactPairs(text: string): string {
  // A value ends where a shell would end it, too: see `secretEnd`.
  return text.replace(/(^|[?&;#\s,])([A-Za-z_][A-Za-z0-9_.-]*)=((?:[^&;#\s,|<>)`$]|\$(?!\())*)/g, (whole, lead: string, name: string, value: string) => {
    // Read decoded, so a value redactUrl left as `REDACTED` and an encoded remainder is not taken again.
    const plain = decoded(value);
    return isCredentialName(name) && isSecretValue(plain.slice(0, secretEnd(plain))) ? `${lead}${name}=${REDACTED}` : whole;
  });
}

/*
 * Oracle's `user/password@host:port/service`, with or without `jdbc:oracle:thin:` in front. Without
 * the prefix a port is required, so that an image by digest (`mcp/github@sha256:...`) or a ref
 * (`owner/repo@v1.2.0`) is not read as a user and a password.
 */
const ORACLE = /^((?:jdbc:)?(?:oracle:[a-z]+:)?)([A-Za-z][\w$#]*)\/([^@\s]+)@((?:\/\/)?[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{2,5})?(?:[/:][\w.$#-]*)?)$/;

function redactOracle(text: string): string {
  const match = ORACLE.exec(text);
  if (!match) return text;
  const [, prefix = "", user = "", password = "", address = ""] = match;
  const oracle = prefix.includes("oracle:") || /^(?:\/\/)?[^:/]+:\d{2,5}(?:[/:]|$)/.test(address);
  if (!oracle || PLACEHOLDER.test(password) || password === REDACTED) return text;
  return `${prefix}${user}/${REDACTED}@${address}`;
}

/**
 * An authorization scheme and its credential wherever they are written: `Bearer <token>` as an
 * argument of its own, or inside a header whose name says nothing. Only a credential that is not
 * plain lower-case letters, so "Basic authentication" in a description is left alone.
 */
function redactSchemes(text: string): string {
  return text.replace(/\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi, (whole, scheme: string, gap: string, credential: string) =>
    /^[a-z]+$/.test(credential) ? whole : `${scheme}${gap}${REDACTED}`,
  );
}

/** A header written as `Name: value`, for a header that is a credential. */
function redactHeader(text: string): string | undefined {
  const header = /^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(\S.*)$/s.exec(text);
  if (!header) return undefined;
  const [, name = "", value = ""] = header;
  const end = secretEnd(value);
  if (!(CREDENTIAL_HEADERS.has(name.toLowerCase()) || isCredentialName(name)) || end === 0 || PLACEHOLDER.test(value.slice(0, end))) return undefined;
  return `${name}: ${REDACTED}${afterSecret(value.slice(end))}`;
}

/**
 * JSON in an argument (`--config {"braveApiKey":"..."}`), its credential-named values replaced.
 * A header map counts: `{"headers":{"Authorization":"Bearer ..."}}`.
 */
function redactJson(text: string): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  let changed = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, child] of Object.entries(node)) {
        if (typeof child === "string" && (isCredentialName(key) || CREDENTIAL_HEADERS.has(key.toLowerCase())) && isSecretValue(child)) {
          out[key] = REDACTED;
          changed = true;
        } else if (typeof child === "string") {
          const next = redactText(child);
          if (next !== child) changed = true;
          out[key] = next;
        } else {
          out[key] = walk(child);
        }
      }
      return out;
    }
    return node;
  };
  const result = walk(parsed);
  return changed ? JSON.stringify(result) : undefined;
}

/*
 * Where one address ends and the next starts in a value that lists them, as GOPROXY does with `,`
 * and `|` (`https://proxy.golang.org,https://ci:<password>@goproxy.corp|direct`). Read as one URL,
 * the first address's host ran to the next `/`, so every address after it kept its password, in a
 * value `launch` records. Found in an audit. Split only where an address starts, so a comma in a
 * query, a name or a list of hosts (`NO_PROXY=localhost,.corp`) stays where it is. Linear: neither
 * separator is in the class the lookahead scans.
 */
const ADDRESS_LIST = /([,|])(?=[a-z][a-z0-9+.-]*:\/\/)/i;

/**
 * Everything that can hide a credential inside one string, in the order that keeps the rest readable.
 *
 * A placeholder anywhere in the string used to stop all of it, so `postgres://admin:pw@${HOST}/db`
 * kept its password. Only a string that is nothing but a placeholder stops here now; every step
 * below leaves the placeholders it meets as written.
 */
function redactText(text: string): string {
  if (ONLY_PLACEHOLDER.test(text)) return text;
  const keyless = withoutPrivateKeys(text);
  if (keyless !== text) return redactText(keyless);
  if (looksRandom(text)) return REDACTED;
  const json = redactJson(text);
  if (json !== undefined) return json;
  const header = redactHeader(text);
  if (header !== undefined) return header;
  // Several words are read one at a time, but not JSON, nor a certificate: each is one value.
  if (wordsOf(text).length > 1 && !parsesAsJson(text) && !PEM_BLOCK.test(text)) return redactWords(text);
  // Several addresses in one value are read one at a time too: see ADDRESS_LIST.
  const listed = text.split(ADDRESS_LIST);
  if (listed.length > 1) return listed.map((piece, index) => (index % 2 === 1 ? piece : redactText(piece))).join("");
  return redactSchemes(redactPowerShellEnv(redactFormats(redactPairs(redactOracle(redactUrl(text))))));
}

/*
 * A private key in PEM, wherever it is written: after a flag, inside a value, in JSON. Its first
 * line starts with dashes, so `--private-key` followed by one read it as the next option, and the
 * key was written into the lock whole. Only a block that says it is private: a certificate or a
 * public key is no secret, and replacing one would hide a change to which key a server trusts.
 *
 * A block runs to its END line only through what a PEM block is written in (base64, line breaks,
 * the `Proc-Type:` headers of an encrypted one), and one with no END line runs only through its
 * base64. Anything else ends it: replacing up to the end of the text hid whatever followed, a
 * command included. Where each run of those ends, and where each END line is, are found once for
 * the whole text, so this stays linear however many BEGIN lines there are.
 */
const PRIVATE_KEY_BEGIN = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,20})-----/g;
const PEM_END = /-----END ([A-Z0-9 ]{1,80})-----/g;
const PEM_TEXT = /[A-Za-z0-9+/=\s\\:,.-]/;
const BASE64_TEXT = /[A-Za-z0-9+/=\r\n\\]/;

/** Text that is one PEM block and nothing else, such as a certificate given as an argument. */
const PEM_BLOCK = /^\s*-----BEGIN [A-Z0-9 ]{1,60}-----[\s\S]*-----END [A-Z0-9 ]{1,60}-----\s*$/;

function withoutPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY")) return text;
  const pemRun = new Int32Array(text.length + 1).fill(text.length);
  const keyRun = new Int32Array(text.length + 1).fill(text.length);
  for (let index = text.length - 1; index >= 0; index -= 1) {
    pemRun[index] = PEM_TEXT.test(text[index]!) ? pemRun[index + 1]! : index;
    keyRun[index] = BASE64_TEXT.test(text[index]!) ? keyRun[index + 1]! : index;
  }
  const ends = new Map<string, Array<{ start: number; end: number }>>();
  for (const match of text.matchAll(PEM_END)) {
    const list = ends.get(match[1]!) ?? [];
    list.push({ start: match.index, end: match.index + match[0].length });
    ends.set(match[1]!, list);
  }
  const looked = new Map<string, number>();
  let out = "";
  let kept = 0;
  for (const match of text.matchAll(PRIVATE_KEY_BEGIN)) {
    if (match.index < kept) continue;
    const label = match[1]!;
    const body = match.index + match[0].length;
    const list = ends.get(label) ?? [];
    let at = looked.get(label) ?? 0;
    while (at < list.length && list[at]!.start < body) at += 1;
    looked.set(label, at);
    const close = list[at];
    const end = close !== undefined && close.start < pemRun[body]! ? close.end : keyRun[body]!;
    out += `${text.slice(kept, match.index)}${REDACTED}`;
    kept = end;
  }
  return `${out}${text.slice(kept)}`;
}

/*
 * PowerShell's `$env:API_KEY='...'`, which sets a variable for the command after it, with or
 * without spaces around the `=`: a name a shell's `NAME=value` rule never reads. A value in double
 * quotes ends at a `$(`, which PowerShell runs, and one without quotes at an operator.
 */
const POWERSHELL_ENV = /(\$env:)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)('(?:[^']|'')*'|"(?:[^"`$]|`[\s\S]|\$(?!\())*(?:"|(?=\$\())|(?:[^\s;|&)<>'"`$]|\$(?!\())+)/gi;

function redactPowerShellEnv(text: string): string {
  if (!/\$env:/i.test(text)) return text;
  return text.replace(POWERSHELL_ENV, (whole, prefix: string, name: string, equals: string, value: string) => {
    const inner = /^(['"])([\s\S]*)\1$/.exec(value)?.[2] ?? value;
    return isCredentialName(name) && isSecretValue(inner) ? `${prefix}${name}${equals}${REDACTED}` : whole;
  });
}

function parsesAsJson(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Where a quote opened at `open` closes, past it; a quote left open runs to the end of the text. */
function pastQuote(text: string, open: number): number {
  const quote = text[open];
  for (let index = open + 1; index < text.length; index += 1) {
    if (quote === '"' && text[index] === "\\") index += 1;
    else if (text[index] === quote) return index + 1;
  }
  return text.length;
}

/**
 * A string split as a shell splits a command line: words of anything but whitespace, where a quoted
 * part keeps its whitespace in. Returned with the whitespace around them, `[gap, word, gap, ...,
 * word, gap]`, so joining the pieces gives the string back. One pass, so linear.
 */
function splitWords(text: string): string[] {
  const pieces: string[] = [];
  let index = 0;
  for (;;) {
    const gap = index;
    while (index < text.length && /\s/.test(text[index]!)) index += 1;
    pieces.push(text.slice(gap, index));
    if (index >= text.length) return pieces;
    const word = index;
    while (index < text.length && !/\s/.test(text[index]!)) index = text[index] === '"' || text[index] === "'" ? pastQuote(text, index) : index + 1;
    pieces.push(text.slice(word, index));
  }
}

function wordsOf(text: string): string[] {
  return splitWords(text).filter((_piece, index) => index % 2 === 1);
}

/**
 * A command line or a list of options inside one string, each word read as an argument would be:
 * `sh -c "exec node server.js --api-key ..."`, `cmd /c "npx srv --api-key ..."`,
 * `JAVA_TOOL_OPTIONS=-Dhttps.proxyUser=bob -Dhttps.proxyPassword=...`. Only `name=value` pairs whose
 * name starts with a letter were read inside a string, so a flag after a space, and a JVM option,
 * was never looked at, and each of those passwords was written into the lock. A word in quotes is
 * read without them and put back in them. What spans words (`Bearer <token>`, `$env:KEY = '...'`) is
 * read across them, and the spacing is kept as written.
 */
function redactWords(text: string): string {
  const pieces = splitWords(text);
  const words = pieces.filter((_piece, index) => index % 2 === 1);
  const quotes = words.map((word) => (word.length >= 2 && (word[0] === '"' || word[0] === "'") && word[word.length - 1] === word[0] ? word[0] : ""));
  const inner = words.map((word, index) => (quotes[index] ? word.slice(1, -1) : word));
  const redacted = redactArgs(inner);
  const joined = pieces
    .map((piece, index) => {
      if (index % 2 === 0) return piece;
      const at = (index - 1) / 2;
      return redacted[at] === inner[at] ? piece : `${quotes[at]}${redacted[at]}${quotes[at]}`;
    })
    .join("");
  return redactSchemes(redactPowerShellEnv(joined));
}

/**
 * Where a credential's value ends, as a shell reads it: at `;`, `&`, `|`, `<`, `>`, `)`, a backtick,
 * `$(` or a line break outside quotes, and at a backtick or `$(` inside double quotes, which the
 * shell runs there too. Replacing everything after `API_KEY=` hid what followed: in
 * `API_KEY=x;curl a`, the command. The cost falls the other way, which is the right way: a secret
 * with one of these in it keeps the part after it.
 */
function secretEnd(value: string): number {
  let quote = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote === "'") {
      if (character === "'") quote = "";
    } else if (quote === '"') {
      if (character === "\\") index += 1;
      else if (character === '"') quote = "";
      else if (character === "`" || value.startsWith("$(", index)) return index;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (";&|<>)`\r\n".includes(character) || value.startsWith("$(", index)) {
      return index;
    }
  }
  return value.length;
}

/** What follows a credential's value: the operators and spacing as written, and the rest read as an argument of its own. */
function afterSecret(rest: string): string {
  const lead = /^(?:[\s;&|<>()`]|\$\()*/.exec(rest)?.[0] ?? "";
  const remainder = rest.slice(lead.length);
  return remainder === "" ? lead : `${lead}${redactArgs([remainder])[0] ?? remainder}`;
}

/** `Bearer <token>` at the start of a value: the scheme, its spacing, and the token. */
const SCHEME_PREFIX = /^((?:Bearer|Basic|Token|Digest)\s+)(\S+)/i;

/** `Bearer <token>`: a credential with its scheme in front, one value however it is spaced. */
const SCHEME_VALUE = /^(?:Bearer|Basic|Token|Digest)\s+\S+$/i;

/**
 * Whether an assignment's value runs on into more of a command line, so that only its first word
 * is the value. With no dash in front, `API_KEY=x node server.js` is how a shell line starts, and
 * the words after the value are the command: taking them all as the credential hid the command, so
 * a pull request could change it and the lock did not move. After an option, the next option
 * (`-Dpassword=x -javaagent:agent.jar`). Anything else is one argument's value however it is
 * spaced (`--password=correct horse`), as are JSON and a credential with its scheme in front.
 */
function runsOn(name: string, value: string): boolean {
  const words = wordsOf(value);
  if (words.length < 2 || /^\s*[[{]/.test(value) || SCHEME_VALUE.test(value.trim())) return false;
  return !name.startsWith("-") || words.slice(1).some((word) => word.startsWith("-"));
}

/** `-u user:password`, `--user user:password`: curl's form, and every tool that copied it. */
function userPassword(name: string, value: string): string | undefined {
  if (!["u", "user", "basic-auth", "proxy-user"].includes(name.replace(/^-+/, "").toLowerCase())) return undefined;
  if (!/^[^:\s]+:[^\s]+$/.test(value) || PLACEHOLDER.test(value)) return undefined;
  return `${value.slice(0, value.indexOf(":"))}:${REDACTED}`;
}

/**
 * Whether the word after a flag is the next option rather than the flag's value. A word that
 * starts with `-` usually is (`--auth --verbose`), but a token can start with one too, and
 * `--token -Xy9...` kept the token. A long word mixing upper case, lower case and digits is taken
 * as the value; a cluster of switches or a JVM option is not that.
 */
function isOption(value: string): boolean {
  if (!value.startsWith("-")) return false;
  // Five dashes start a PEM block, which is a value: a key, when it follows a flag named for one.
  if (value.startsWith("-----BEGIN ")) return false;
  return value.startsWith("--") || value.length < 12 || !(/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value));
}

/**
 * Whether the word after a flag is more likely the next operand than the flag's value: a scoped
 * package (`@scope/pkg`, which npm keeps lower case) or a file by its extension. A boolean
 * credential flag (`--auth`) followed by `server.js` is not a key.
 *
 * Any word with a `/` in it, or starting with `@`, used to count, and that is most base64: an AWS
 * secret key has a `/` in it more often than not, and `--aws-secret-access-key <key>` was written
 * into the lock whole.
 */
function looksLikeAnOperand(value: string): boolean {
  return (
    /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*(?:@[\w.^~<>=*+-]+)?$/.test(value) ||
    /^[\w@.+/\\:-]*\.(?:m?[jt]sx?|cjs|cts|py|json|ya?ml|toml|sh|exe|pem|key|crt|cer|txt|env)$/i.test(value)
  );
}

/** A `-p` value that is a port or a port mapping (`-p8080`, `-p127.0.0.1:8080:80/tcp`), not a password. */
const PORTS = /^[\d.:[\]]+(?:\/[a-z]+)?$/;

/**
 * `args` with every credential written literally in them replaced by {@link REDACTED}.
 *
 * Handles a flag and its value (`--api-key KEY`, `--api-key=KEY`), an environment assignment in
 * an argument (`-e GITHUB_TOKEN=ghp_...`, as `docker run` takes them), a header glued to its flag
 * (`-HAuthorization: ...`), MySQL's `-u<user> -p<password>`, a URL's userinfo or credential
 * parameter, an Oracle or JDBC connection string, an issuer-formatted token anywhere, a private
 * key in PEM, and an argument that is nothing but a long random token. An argument of several
 * words, a script or a list of options, is read a word at a time. Arguments are returned in place
 * and in order, so a change to anything else about how a server is started is still drift.
 */
export function redactArgs(args: readonly string[]): string[] {
  const out = [...args];
  // `-p` glued to a value is MySQL's password only beside its `-u`; to most tools it is a port or a path.
  const mysqlStyle = args.some((argument) => /^(?:-u|--user(?:=|$))/.test(argument));
  for (let index = 0; index < out.length; index += 1) {
    const argument = withoutPrivateKeys(out[index] ?? "");

    // `--name=value`, `-n=value`, and `NAME=value` (an environment assignment).
    const assignment = /^(-{0,2}[A-Za-z][A-Za-z0-9_.-]*)=(.*)$/s.exec(argument);
    if (assignment) {
      const [, name = "", value = ""] = assignment;
      const credential = isCredentialName(name);
      // `Authorization=Bearer <token>`: the scheme and its token are the value, and what follows them is not.
      const scheme = credential ? SCHEME_PREFIX.exec(value) : null;
      const token = scheme ? scheme[2]!.slice(0, secretEnd(scheme[2]!)) : "";
      if (scheme && token !== "" && !PLACEHOLDER.test(token)) {
        out[index] = `${name}=${REDACTED}${afterSecret(value.slice(scheme[1]!.length + token.length))}`;
        continue;
      }
      if (runsOn(name, value)) {
        out[index] = redactWords(argument);
        continue;
      }
      // The value ends where a shell would end it, and what follows is read on its own: see secretEnd.
      const end = secretEnd(value);
      if (credential && isSecretValue(value.slice(0, end))) {
        out[index] = `${name}=${REDACTED}${afterSecret(value.slice(end))}`;
        continue;
      }
      // `--user=alice:pw`, which was kept whole while `--user alice:pw` was not.
      const login = name.startsWith("-") ? userPassword(name, value.slice(0, end)) : undefined;
      // Any other assignment: its value can still hold a header, a URL with a password, JSON, a token.
      out[index] = login === undefined ? `${name}=${redactText(value)}` : `${name}=${login}${afterSecret(value.slice(end))}`;
      continue;
    }

    // `-HAuthorization: Bearer ...`: a header glued to its flag, as curl takes `-H`.
    const glued = /^(-[A-Za-z])([A-Za-z][A-Za-z0-9-]*\s*:.*)$/s.exec(argument);
    const header = glued ? redactHeader(glued[2] ?? "") : undefined;
    if (glued && header !== undefined) {
      out[index] = `${glued[1]}${header}`;
      continue;
    }
    if (mysqlStyle) {
      // Not a port, and not a single-dash option in lower case (`-port`, `-path`), as Go's flags are written.
      const glued = /^-p(.+)$/s.exec(argument)?.[1];
      const password = glued?.slice(0, secretEnd(glued));
      if (glued !== undefined && password && !PORTS.test(password) && !/^[a-z][a-z-]*$/.test(password) && !PLACEHOLDER.test(password) && password !== REDACTED) {
        out[index] = `-p${REDACTED}${afterSecret(glued.slice(password.length))}`;
        continue;
      }
    }

    // `--name value`: the flag names a credential, so the next argument is one.
    const flag = /^-{1,2}([A-Za-z][A-Za-z0-9_.-]*)$/.exec(argument);
    const next = out[index + 1];
    if (flag && next !== undefined && !isOption(next)) {
      const name = flag[1] ?? "";
      const keyless = withoutPrivateKeys(next);
      const value = keyless.slice(0, secretEnd(keyless));
      const rest = keyless.slice(value.length);
      if (isCredentialName(name) && isSecretValue(value) && !looksLikeAnOperand(value)) {
        out[index + 1] = `${REDACTED}${afterSecret(rest)}`;
        index += 1;
        continue;
      }
      const login = userPassword(name, value);
      if (login !== undefined) {
        out[index + 1] = `${login}${afterSecret(rest)}`;
        index += 1;
        continue;
      }
    }

    out[index] = redactText(argument);
  }
  return out;
}

/**
 * A `command` with a credential written into it.
 *
 * Most are one word -- `npx`, `docker`, a path -- and are left as they are. But a config can put a
 * whole command line there (`"command": "npx -y srv --api-key ..."`), and that was written to the
 * lock and quoted by the spawn error whole. Each word is read as an argument would be, the spaces
 * between them are kept as written, and what spans words (`Bearer <token>`) is read across them.
 */
export function redactCommand(command: string): string {
  const pieces = withoutPrivateKeys(command).split(/(\s+)/);
  const words = redactArgs(pieces.filter((_piece, index) => index % 2 === 0));
  const joined = pieces.map((piece, index) => (index % 2 === 0 ? (words[index / 2] ?? piece) : piece)).join("");
  return redactSchemes(redactPowerShellEnv(joined));
}

/**
 * A `cwd` with a credential in one of its segments: one in an issuer's format, or too random to be
 * a directory anybody named. It is recorded as the config writes it, before `${VAR}` expansion
 * and before a relative path is anchored, so it is the same on every machine; this changes
 * nothing about that. A UUID or a long hex directory is left alone, unlike in a hosted server's
 * address: on a disk it is a checkout or a cache, not a key.
 */
export function redactCwd(cwd: string): string {
  return cwd
    .split(/([\\/])/)
    .map((segment) => {
      if (segment === "" || segment === "/" || segment === "\\" || PLACEHOLDER.test(segment)) return segment;
      return looksRandom(segment) ? REDACTED : redactFormats(segment);
    })
    .join("");
}

/*
 * Path words that say the next part of the path names a revision: `raw`, `blob`, `tree`, `commit`
 * on GitHub and every forge that copied its URLs (GitHub Enterprise, GitLab, Gitea, Forgejo,
 * sourcehut), `archive` for a tarball of one, and gitiles' `+`.
 *
 * The code-host list above covers the public forges by name, and a self-hosted one has a name no
 * list can hold: `github.acme-corp.com/raw/acme/srv/<sha>/server.py` had its commit replaced as a
 * key, so swapping one commit for another compared clean. Found in a security review. A segment
 * is kept only when it is exactly the length of a commit id -- 40 hex characters for SHA-1, 64
 * for SHA-256 -- and follows one of these words, so a 32-character key under `/raw/` is still a key.
 */
const REVISION_WORDS = new Set(["raw", "blob", "blobs", "tree", "trees", "commit", "commits", "archive", "src", "+"]);
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** How redactPath reads a path: see pathOptions. */
export interface PathOptions {
  /** On a code host, where a segment shaped like a key is the commit, branch or gist being fetched. */
  contentAddressed?: boolean;
  /**
   * A `file:` URL's, which is a path on a disk, read as a cwd is: a long name of letters and digits
   * there is a temporary or cache directory (macOS's `/var/folders/<id>/T/`), not a key.
   */
  onDisk?: boolean;
}

/**
 * A URL path with any segment that is a credential replaced, for hosted servers whose address
 * embeds the key (`https://host/api/<token>/mcp`) or a path parameter that carries one
 * (`/mcp;token=...`). The rest of the path stays, so a server that moves to a different path or
 * host is still drift.
 */
export function redactPath(pathname: string, options: PathOptions = {}): string {
  let revisionPath = false;
  return pathname
    .split("/")
    .map((segment) => {
      const afterRevisionWord = revisionPath;
      if (REVISION_WORDS.has(decoded(segment).toLowerCase())) revisionPath = true;
      if (segment === "" || PLACEHOLDER.test(decoded(segment))) return segment;
      if (looksRandom(segment)) return REDACTED;
      // A UUID or a long hex string in a hosted server's address is its key far more often than
      // not (Pipedream, Composio and the like put the account's key there). On a code host it is
      // a commit or a gist, and it is the thing being pinned; so is a commit id under a path word
      // that says a revision comes next, on any host.
      const commit = afterRevisionWord && COMMIT_ID.test(segment);
      const keyShaped = (text: string) => !options.contentAddressed && (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text) || /^[0-9a-f]{32,}$/i.test(text));
      if (!commit && keyShaped(segment)) return REDACTED;
      /*
       * A shorter key, of letters and digits (keyLike). Not on a code host, nor after a word that
       * says a revision comes next, where a branch or a tag is named like one
       * (`release2024candidate1`) and is the version being run, nor on a disk.
       */
      const plain = decoded(segment);
      const shortKey = (text: string) => !options.contentAddressed && !options.onDisk && !afterRevisionWord && keyLike(text);
      if (shortKey(plain)) return REDACTED;
      /*
       * The same behind an issuer's short prefix. Firecrawl documents its hosted server as
       * `https://mcp.firecrawl.dev/{FIRECRAWL_API_KEY}/v2/mcp`, and its keys are `fc-` and 32 hex
       * characters, which is neither all hex nor random by the rules above, so the key was kept.
       * Only what follows the prefix is read, by the same rules: `my-server` and `v2` are not keys.
       */
      const prefixed = /^[A-Za-z][A-Za-z0-9]{0,11}[-_](.+)$/.exec(segment)?.[1];
      if (prefixed !== undefined && (looksRandom(prefixed) || keyShaped(prefixed) || shortKey(prefixed))) return REDACTED;
      // Base64 with its padding: no name a path is built from ends in `=`, and a key often does.
      if (/^[A-Za-z0-9+_-]{16,}={1,2}$/.test(plain) && /[a-z]/.test(plain) && /[A-Z]/.test(plain)) return REDACTED;
      return redactFormats(redactPairs(segment));
    })
    .join("/");
}

/** How many credentials were left out of a locked transport, for saying so. */
export function countRedacted(transport: { args?: readonly string[]; url?: string; command?: string; cwd?: string }): number {
  const occurrences = (text: string) => text.split(REDACTED).length - 1;
  return (
    (transport.args ?? []).reduce((total, argument) => total + occurrences(argument), 0) +
    occurrences(transport.url ?? "") +
    occurrences(transport.command ?? "") +
    occurrences(transport.cwd ?? "")
  );
}
