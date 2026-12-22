/**
 * Comparing a pinned plugin with the plugin as it is now.
 *
 * A plugin is pinned as the hash of every file in it, so a change is a file: added, changed or
 * removed, named by its path (`member`), and ranked by what that path does (`pluginFileRole`), a
 * removal as well: a hook or a definitions file taken away changes what runs, and one renamed to
 * another case is a removal beside an addition.
 * Where the files came from -- the marketplace's commit, the plugin's commit, the npm version --
 * is outside the digest and is not drift when it moves on its own. It is used for a link the
 * reviewer can follow to the lines, since the lock does not hold them, and for one check: an npm
 * tarball or an archive whose own hash moved while every file hashes the same is reported.
 */
import { stableKey } from "../lock/canonical";
import type { LockedMarketplaceSource, LockedPlugin, LockedPluginOrigin } from "../lock/types";
import { MARKETPLACE_ENTRY_FILE, pluginFileRole } from "../plugins/paths";
import type { Change, ChangeKind } from "./types";
import { SEVERITY } from "./types";

function change(kind: ChangeKind, name: string, summary: string, extra?: Partial<Change>): Change {
  return { kind, severity: SEVERITY[kind], server: name, summary, ...extra };
}

/** The fields of an origin that say where the entry points, as opposed to what that resolved to. */
export function originWhere(origin: LockedPluginOrigin): Partial<LockedPluginOrigin> {
  const { commit: _commit, version: _version, integrity: _integrity, sha256: _sha256, ...where } = origin;
  return where;
}

/** `github acme/formatter at v2.0.0`, `npm @acme/formatter@^2`, for a summary. */
export function describeOrigin(origin: Partial<LockedPluginOrigin>): string {
  const at = origin.requested !== undefined ? ` at ${origin.requested}` : "";
  switch (origin.type) {
    case "relative":
      return `${origin.path ?? "."} in the marketplace`;
    case "github":
      return `github ${origin.repo ?? "?"}${at}`;
    case "url":
      // Codex's `url` source can name a folder in the repository, as `git-subdir` does.
      return `${origin.url ?? "?"}${origin.path !== undefined ? ` › ${origin.path}` : ""}${at}`;
    case "git-subdir":
      return `${origin.url ?? "?"} › ${origin.path ?? "?"}${at}`;
    case "npm":
      return `npm ${origin.package ?? origin.url ?? "?"}${origin.requested !== undefined ? `@${origin.requested}` : ""}`;
    case "archive":
      return `${origin.url ?? "?"}`;
    default:
      return "an unknown source";
  }
}

export function describeMarketplace(source: LockedMarketplaceSource): string {
  const at = source.ref !== undefined ? ` at ${source.ref}` : "";
  switch (source.source) {
    case "github":
      return `github ${source.repo ?? "?"}${at}${source.builtIn ? " (built in)" : ""}`;
    case "git":
      return `${source.url ?? "?"}${at}`;
    case "url":
      return `${source.url ?? "?"}`;
    case "file":
    case "directory":
      return `${source.path ?? "?"} in this repository`;
    case "settings":
      return "the settings file itself";
  }
}

/** `owner/repo` when the source is a repository on github.com, else nothing. */
function githubRepo(location: { repo?: string; url?: string; type?: string; source?: string }): string | undefined {
  if ((location.type === "github" || location.source === "github") && location.repo !== undefined) return location.repo;
  if (location.url === undefined) return undefined;
  const match = /^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(location.url);
  return match?.[1];
}

const SHORT = 12;

/** A GitHub compare URL between two commits of one repository, or nothing when there is no such pair. */
function compareUrl(repo: string | undefined, was: string | undefined, now: string | undefined): string | undefined {
  if (repo === undefined || was === undefined || now === undefined || was === now) return undefined;
  if (!/^[0-9a-f]{40}$/.test(was) || !/^[0-9a-f]{40}$/.test(now)) return undefined;
  return `https://github.com/${repo}/compare/${was.slice(0, SHORT)}...${now.slice(0, SHORT)}`;
}

/**
 * Where a reviewer can read what changed in a file, as the end of a sentence, or nothing.
 *
 * The marketplace's entry moves with the marketplace's commits; every other file with the plugin's,
 * which for a plugin kept inside the marketplace are the same commits.
 */
function whereToRead(path: string, before: LockedPlugin, after: LockedPlugin): string | undefined {
  const sameMarketplace = stableKey(before.marketplace.source) === stableKey(after.marketplace.source);
  const marketplaceRepo = sameMarketplace ? githubRepo(after.marketplace.source) : undefined;
  if (path === MARKETPLACE_ENTRY_FILE || after.origin.type === "relative") {
    const url = compareUrl(marketplaceRepo, before.marketplace.commit, after.marketplace.commit);
    return url ? `compare ${url}` : undefined;
  }
  // A new `ref` in the same repository still has a comparison; another repository does not.
  const location = (origin: LockedPluginOrigin) => stableKey({ type: origin.type, repo: origin.repo, url: origin.url, package: origin.package, path: origin.path });
  if (location(before.origin) !== location(after.origin)) return undefined;
  if (after.origin.type === "npm" && before.origin.version !== undefined && after.origin.version !== undefined && before.origin.version !== after.origin.version && after.origin.package) {
    return `compare with npm diff --diff=${after.origin.package}@${before.origin.version} --diff=${after.origin.package}@${after.origin.version}`;
  }
  const url = compareUrl(githubRepo(after.origin), before.origin.commit, after.origin.commit);
  return url ? `compare ${url}` : undefined;
}

const ROLE_KIND = { context: "plugin.context.changed", code: "plugin.code.changed", other: "plugin.file.changed" } as const satisfies Record<string, ChangeKind>;
const ROLE_WORDS = { context: "it reaches the model", code: "it runs, or decides what runs", other: "" } as const;
const ROLE_GONE = { context: "it reached the model", code: "it ran, or decided what ran", other: "" } as const;

function compareFiles(name: string, before: LockedPlugin, after: LockedPlugin): Change[] {
  const changes: Change[] = [];
  const read = (files: Record<string, string>, path: string) => (Object.hasOwn(files, path) ? files[path] : undefined);
  const paths = [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort();
  for (const path of paths) {
    const was = read(before.files, path);
    const now = read(after.files, path);
    if (was === now) continue;
    const link = whereToRead(path, before, after);
    const tail = link ? `; ${link}` : "";
    const role = pluginFileRole(path);
    /*
     * Ranked by what it did, as an addition is by what it does. Every removal was low, so an update
     * that renamed `.mcp.json` to `.MCP.json` read as a low "removed" beside the addition, and a
     * hook that guarded something could be taken away at the severity of a README.
     */
    if (now === undefined) {
      const why = ROLE_GONE[role] ? `, and ${ROLE_GONE[role]}` : "";
      changes.push(change(ROLE_KIND[role], name, `${path} removed${why}${tail}`, { member: path, before: was }));
      continue;
    }
    const what = was === undefined ? "added" : "changed";
    const why = ROLE_WORDS[role] ? `, and ${ROLE_WORDS[role]}` : "";
    changes.push(change(ROLE_KIND[role], name, `${path} ${what}${why}${tail}`, { member: path, ...(was === undefined ? {} : { before: was }), after: now }));
  }
  return changes;
}

/**
 * Whether the settings or the marketplace now point the plugin somewhere else. Compared on its own,
 * before the files, because the case it exists for can leave every file the same for now: a
 * marketplace moved to a fork that has not diverged yet.
 */
function compareSource(name: string, before: LockedPlugin, after: LockedPlugin): Change[] {
  const marketplaceMoved = stableKey(before.marketplace.source) !== stableKey(after.marketplace.source);
  const originMoved = stableKey(originWhere(before.origin)) !== stableKey(originWhere(after.origin));
  if (!marketplaceMoved && !originMoved) return [];
  const parts: string[] = [];
  if (marketplaceMoved) parts.push(`its marketplace is now ${describeMarketplace(after.marketplace.source)} (was ${describeMarketplace(before.marketplace.source)})`);
  if (originMoved) parts.push(`its files now come from ${describeOrigin(originWhere(after.origin))} (was ${describeOrigin(originWhere(before.origin))})`);
  return [
    change("plugin.source.changed", name, `${parts.join("; ")}: a different plugin under the same name until shown otherwise`, {
      before: { marketplace: before.marketplace.source, origin: originWhere(before.origin) },
      after: { marketplace: after.marketplace.source, origin: originWhere(after.origin) },
    }),
  ];
}

/** `sha512-AbCd…`, for a summary. */
function shortHash(value: string | undefined): string {
  if (value === undefined) return "none";
  return value.length > 19 ? `${value.slice(0, 19)}…` : value;
}

/**
 * Whether the npm tarball or the archive the files were read from is not the one pinned, while the
 * files read from it all hash as pinned. New bytes that hold the same files are not a release
 * anybody needs to make, so they are reported, for a person to look at before the lock takes them.
 * Only when no file changed: a release that changes a file says so by that file, and its new hash
 * beside it would be the same news twice.
 */
function compareArchive(name: string, before: LockedPlugin, after: LockedPlugin): Change[] {
  const field = before.origin.type === "npm" ? "integrity" : before.origin.type === "archive" ? "sha256" : undefined;
  if (field === undefined || after.origin.type !== before.origin.type) return [];
  const was = before.origin[field];
  const now = after.origin[field];
  if (was === undefined || was === now) return [];
  const noun = field === "integrity" ? "npm tarball" : "archive";
  return [
    change("plugin.source.changed", name, `the ${noun} it comes from is not the one pinned (${field} ${shortHash(now)}, was ${shortHash(was)}), though every file in it hashes as pinned`, {
      before: { origin: before.origin },
      after: { origin: after.origin },
    }),
  ];
}

export function comparePlugin(name: string, before: LockedPlugin, after: LockedPlugin): Change[] {
  const changes = compareSource(name, before, after);
  // The digest covers the files and nothing else, so a matching digest means no file moved.
  if (before.digest === after.digest && changes.length === 0) return compareArchive(name, before, after);
  return [...changes, ...compareFiles(name, before, after)];
}

export function pluginAdded(name: string, entry: LockedPlugin): Change {
  const count = Object.keys(entry.files).length;
  return change("plugin.added", name, `new plugin with ${count} file${count === 1 ? "" : "s"}, from ${describeOrigin(originWhere(entry.origin))} via ${describeMarketplace(entry.marketplace.source)}`, {
    after: entry,
  });
}

export function pluginRemoved(name: string, entry: LockedPlugin): Change {
  return change("plugin.removed", name, "plugin is no longer enabled in any settings file this tool reads", { before: entry });
}
