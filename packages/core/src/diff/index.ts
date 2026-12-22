/** Comparing a freshly captured lock against the committed one. */
import { stableKey } from "../lock/canonical";
import { isEscalation, redactLaunchEnv, redactTransport } from "../lock/normalize";
import type {
  LockedPrompt,
  LockedResource,
  LockedResourceTemplate,
  LockedMcpServer,
  LockedProvenance,
  LockedSubject,
  LockedTool,
  Lockfile,
} from "../lock/types";
import { isMcpServer, isPlugin } from "../lock/types";
import { comparePlugin, pluginAdded, pluginRemoved } from "./plugins";
import { toolCapabilities, type CapabilitySeverity } from "../risk/capability";
import { schemaDirections } from "./schema";
import type { Change, ChangeKind, Severity } from "./types";
import { SEVERITY, sortChanges } from "./types";

function change(kind: ChangeKind, server: string, summary: string, extra?: Partial<Change>): Change {
  return { kind, severity: SEVERITY[kind], server, summary, ...extra };
}

function same(a: unknown, b: unknown): boolean {
  return stableKey(a ?? null) === stableKey(b ?? null);
}

/**
 * Members grouped by their key, every copy kept.
 *
 * A Map from key to member kept the last of two tools with the same name and dropped the first
 * without a word. A server that listed a poisoned `read_file` ahead of the approved one compared
 * clean: the approved copy was the one compared, and the poisoned one was never looked at. Which
 * copy a client uses is the client's business, so every copy is compared.
 */
function groupBy<T>(members: T[] | undefined, key: (member: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const member of members ?? []) {
    const k = key(member);
    const group = groups.get(k);
    if (group) group.push(member);
    else groups.set(k, [member]);
  }
  return groups;
}

/**
 * Each different copy once, in the order first seen, with how many times it appears.
 *
 * Copies that share a key and a digest are the same declaration, and describing every one of
 * them said the same thing as many times as the server chose to repeat it. That is how a reading
 * of about 20 KB, one tool declared 1,500 times, became a 206 MB change list and a gigabyte of
 * memory in the control plane, which runs this engine for every tenant on one thread. Found in a
 * security review. Reporting each different copy once keeps what is said proportional to what
 * was sent, and the count keeps the repetition itself visible.
 *
 * Digests are trusted to tell copies apart here exactly as they are when copies pair off below:
 * both callers reseal what they compare.
 */
function distinct<T extends { digest: string }>(members: readonly T[]): Array<{ member: T; count: number }> {
  const seen = new Map<string, { member: T; count: number }>();
  for (const member of members) {
    const entry = seen.get(member.digest);
    if (entry) entry.count += 1;
    else seen.set(member.digest, { member, count: 1 });
  }
  return [...seen.values()];
}

/**
 * What a server declares, flattened so that an extension is one of the names.
 *
 * `capabilities` is a handful of top-level keys, and one of them, `extensions`, is a map of
 * reverse-DNS ids: that is the mechanism the specification uses to ship capability outside the
 * core. Comparing only the top level means a server that gains an extension still has
 * `extensions` before and after, so nothing reads as gained and the finding lands on the generic
 * "declared capabilities changed" with the detail left inside a JSON blob for a reviewer to go
 * and read. As more of what a server can do arrives as an extension, "what did this one just
 * gain" becomes an extension question, and it deserves an answer in words.
 *
 * The `extensions` key itself is not a name. Reporting both it and the id it contains would say
 * the same thing twice on the reading where a server declares its first extension.
 *
 * Each name keeps what it declares, so a value that changed under a name both sides have is seen.
 */
function declaredNames(capabilities: LockedMcpServer["capabilities"]): Map<string, unknown> {
  const names = new Map<string, unknown>();
  for (const [key, value] of Object.entries(capabilities ?? {})) {
    if (key === "extensions" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const [id, settings] of Object.entries(value)) names.set(`extensions/${id}`, settings);
      continue;
    }
    names.set(key, value);
  }
  return names;
}

/**
 * Describes the delta between two capability maps in the direction that matters.
 *
 * Names gained or lost say which way the server moved, and a name kept with a different value is
 * said beside them. Only names were compared, so `{tools: {}, logging: {}}` becoming
 * `{tools: {listChanged: true}}` read "server no longer declares logging", a low narrowing, and the
 * change to `tools` was in the JSON for a reviewer to find. Found in a security review.
 */
function compareCapabilities(before: LockedMcpServer, after: LockedMcpServer, name: string): Change[] {
  if (same(before.capabilities, after.capabilities)) return [];
  const sides = { before: before.capabilities, after: after.capabilities };
  // Maps, not `includes`: the server chooses how many extension ids it declares.
  const had = declaredNames(before.capabilities);
  const has = declaredNames(after.capabilities);
  const gained = [...has.keys()].filter((key) => !had.has(key));
  const lost = [...had.keys()].filter((key) => !has.has(key));
  const moved = [...had].filter(([key, value]) => has.has(key) && !same(value, has.get(key))).map(([key]) => key);

  if (gained.length > 0 && lost.length > 0) return [change("server.capabilities.changed", name, "declared capabilities changed", sides)];
  const changes: Change[] = [];
  if (gained.length > 0) changes.push(change("server.capabilities.widened", name, `server now declares ${gained.join(", ")}`, sides));
  if (lost.length > 0) changes.push(change("server.capabilities.narrowed", name, `server no longer declares ${lost.join(", ")}`, sides));
  if (moved.length > 0) changes.push(change("server.capabilities.changed", name, `server changed what it declares for ${moved.join(", ")}`, sides));
  // Something moved that is neither a name nor a value under one: an empty `extensions` map, say.
  return changes.length > 0 ? changes : [change("server.capabilities.changed", name, "declared capabilities changed", sides)];
}


/*
 * What a tool can do, compared across a reading.
 *
 * The schema diff says a tool "accepts input it did not before", which is the same sentence
 * whether the new argument is `nickname` or `command`. The classifier already knows the
 * difference and says so at pin time; the diff did not ask, so the finding a reviewer approved
 * described arbitrary command execution in the words of an optional string.
 *
 * A tool that is new is compared against nothing, so everything it can do is gained. That is the
 * honest reading: a server that adds a tool taking `command` has gained command execution just as
 * surely as one that adds the argument to a tool already there.
 */
const CAPABILITY_SEVERITY: Record<CapabilitySeverity, Severity> = {
  critical: "high",
  high: "high",
  medium: "medium",
  low: "low",
};

function compareToolCapabilities(server: string, before: LockedTool[] | undefined, after: LockedTool[] | undefined): Change[] {
  const previous = groupBy(before, (tool) => tool.name);
  const changes: Change[] = [];
  /*
   * Classified once per name and once per different copy. What the pinned copies could do was
   * worked out again for every copy on the new side, so a server repeating one tool 5,000 times
   * on both sides cost 25 million classifications, about six seconds of a thread the control
   * plane shares between tenants. Found in a security review.
   */
  const approvedByName = new Map<string, Set<string>>();
  const classified = new Set<string>();
  // One finding per tool and capability, however many copies gained it.
  const reported = new Set<string>();

  for (const tool of after ?? []) {
    /*
     * Only tools that were already here. A tool that is new is reported once, by `tool.added`,
     * which names what it can do: raising a second finding for the same fact makes a reviewer
     * read the arrival of one tool twice.
     */
    const existing = previous.get(tool.name);
    if (!existing) continue;
    const copy = `${tool.name}\u0000${tool.digest}`;
    if (classified.has(copy)) continue;
    classified.add(copy);
    // Against every copy that was pinned under this name: what any of them could do was approved.
    let had = approvedByName.get(tool.name);
    if (!had) {
      had = new Set(distinct(existing).flatMap(({ member }) => toolCapabilities(member).map((capability) => capability.kind)));
      approvedByName.set(tool.name, had);
    }
    for (const capability of toolCapabilities(tool)) {
      if (had.has(capability.kind)) continue;
      const finding = `${tool.name}\u0000${capability.kind}`;
      if (reported.has(finding)) continue;
      reported.add(finding);
      changes.push(
        change("tool.capability.gained", server, `can now ${capability.kind} (${capability.evidence})`, {
          member: tool.name,
          severity: CAPABILITY_SEVERITY[capability.severity],
          after: { kind: capability.kind, severity: capability.severity, evidence: capability.evidence },
        }),
      );
    }
  }
  return changes;
}

function compareTool(name: string, before: LockedTool, after: LockedTool): Change[] {
  if (before.digest === after.digest) return [];
  const changes: Change[] = [];
  const at = { member: before.name };

  if (!same(before.description, after.description)) {
    changes.push(
      change("tool.description.changed", name, `description changed (${before.description?.length ?? 0} → ${after.description?.length ?? 0} characters)`, {
        ...at,
        before: before.description,
        after: after.description,
      }),
    );
  }

  /*
   * Each direction its own finding. One verdict for the schema made a widening beside any narrowing
   * `tool.input_schema.changed`, medium, which a policy that blocks on high lets through: a guard
   * lifted from one property hid behind a bound added to another. Found in a security review.
   * `changed` is left for a change that goes neither way this heuristic can tell.
   */
  const input = schemaDirections(before.inputSchema, after.inputSchema);
  if (input !== "same") {
    const schemas = { ...at, before: before.inputSchema, after: after.inputSchema };
    const both = input.widened && input.narrowed;
    if (input.widened) changes.push(change("tool.input_schema.widened", name, both ? "accepts input it did not before, beside the input it no longer accepts" : "accepts input it did not before", schemas));
    if (input.narrowed) changes.push(change("tool.input_schema.narrowed", name, both ? "accepts less input than before, beside the input it now accepts" : "accepts less input than before", schemas));
    if (!input.widened && !input.narrowed) changes.push(change("tool.input_schema.changed", name, "input schema changed", schemas));
  }

  if (!same(before.outputSchema, after.outputSchema)) {
    changes.push(change("tool.output_schema.changed", name, "output schema changed", { ...at, before: before.outputSchema, after: after.outputSchema }));
  }

  if (!same(before.behavior, after.behavior)) {
    const escalated = isEscalation(before.behavior, after.behavior);
    changes.push(
      change(escalated ? "tool.behavior.escalated" : "tool.behavior.relaxed", name, escalated ? describeEscalation(before, after) : "declares fewer powers than before", {
        ...at,
        before: before.behavior,
        after: after.behavior,
      }),
    );
  }

  if (!same(before.headerParams, after.headerParams)) {
    changes.push(
      change("tool.header_params.changed", name, "arguments mirrored into HTTP headers changed", { ...at, before: before.headerParams ?? [], after: after.headerParams ?? [] }),
    );
  }

  /*
   * The digest covers more than the fields called out above -- title, icons, `_meta`, how it may
   * be run. Whichever of those moved is reported, beside any other finding. They used to be
   * reported only when nothing else had fired, so a tool whose title and description changed
   * together showed the description alone: the title a client shows in place of the name changed
   * and nobody was told, and accepting approved it unseen. Found by changing both at once.
   *
   * If none of them moved and nothing else fired, something in the remainder did, and silence
   * would be worse than a vague finding.
   */
  const moved = [
    !same(before.title, after.title) ? "title" : "",
    // A second title a client shows in place of the name, and the same finding for the same reason.
    !same(before.annotations?.title, after.annotations?.title) ? "annotations.title" : "",
    !same(before.icons, after.icons) ? "icons" : "",
    !same(before.execution, after.execution) ? `how it may be run (${describeExecution(before.execution)} → ${describeExecution(after.execution)})` : "",
    !same(before.meta, after.meta) ? "_meta" : "",
  ].filter(Boolean);
  if (moved.length > 0 || changes.length === 0) {
    changes.push(change("tool.changed", name, `tool definition changed: ${moved.length > 0 ? moved.join(", ") : "a field this report has no finding for"}`, { ...at, before, after }));
  }
  return changes;
}

function describeExecution(execution: LockedTool["execution"]): string {
  const support = execution?.["taskSupport"];
  return typeof support === "string" ? `task support ${support}` : "unstated";
}

function describeEscalation(before: LockedTool, after: LockedTool): string {
  const gained: string[] = [];
  if (before.behavior.readOnly && !after.behavior.readOnly) gained.push("may now modify");
  if (!before.behavior.destructive && after.behavior.destructive) gained.push("may now destroy");
  if (before.behavior.idempotent && !after.behavior.idempotent) gained.push("repeat calls now compound");
  if (!before.behavior.openWorld && after.behavior.openWorld) gained.push("may now reach external systems");
  return gained.join("; ");
}

interface MemberSpec<T> {
  key: (member: T) => string;
  label: (member: T) => string;
  added: ChangeKind;
  removed: ChangeKind;
  changed: ChangeKind;
  noun: string;
  /** Extra wording for a member that is new, where arriving is itself the finding. */
  arriving?: (member: T) => string;
}

function compareMembers<T extends { digest: string }>(
  name: string,
  before: T[] | undefined,
  after: T[] | undefined,
  spec: MemberSpec<T>,
  deep?: (key: string, a: T, b: T) => Change[],
): Change[] {
  const changes: Change[] = [];
  const previous = groupBy(before, spec.key);
  const next = groupBy(after, spec.key);

  for (const [key, members] of next) {
    const existing = previous.get(key);
    if (!existing) {
      for (const { member, count } of distinct(members)) {
        const extra = spec.arriving?.(member);
        changes.push(
          change(spec.added, name, `new ${spec.noun} ${spec.label(member)}${extra ? ` \u00b7 ${extra}` : ""}${count > 1 ? ` \u00b7 declared ${count} times` : ""}`, { member: spec.label(member), after: member }),
        );
      }
      continue;
    }

    /*
     * Identical copies pair off first, so a server that reorders its list compares clean. What is
     * left on the new side is compared against what is left on the old one, one for one, or,
     * where a copy was added beside the approved one, against the approved one: a second
     * `read_file` is described by how it differs from the first, which is the finding a reviewer
     * needs.
     *
     * Counted rather than searched: finding each copy's twin by scanning the other side was
     * quadratic in how many copies the server sent.
     */
    const unmatched = new Map<string, number>();
    for (const copy of existing) unmatched.set(copy.digest, (unmatched.get(copy.digest) ?? 0) + 1);
    const unpairedAfter: T[] = [];
    for (const member of members) {
      const left = unmatched.get(member.digest) ?? 0;
      if (left > 0) unmatched.set(member.digest, left - 1);
      else unpairedAfter.push(member);
    }
    const unpairedBefore: T[] = [];
    for (const copy of existing) {
      const left = unmatched.get(copy.digest) ?? 0;
      if (left === 0) continue;
      unpairedBefore.push(copy);
      unmatched.set(copy.digest, left - 1);
    }

    /*
     * Every different copy is still reported, and each is said once. A pair of copies already
     * described says nothing new the second time; a further copy of an approved definition is
     * one finding for the name, not one per copy; and only the first copy that matches nothing
     * pinned is described against the approved one. Describing every such copy against it
     * repeated the approved definition once per copy, so one large approved tool and thousands
     * of small variants of it made a change list thousands of times the size of either.
     */
    const approved = new Set(existing.map((copy) => copy.digest));
    const described = new Set<string>();
    let duplicate: T | undefined;
    let comparedSurplus = false;
    for (const [index, member] of unpairedAfter.entries()) {
      const own = unpairedBefore[index];
      if (own === undefined && approved.has(member.digest)) {
        duplicate ??= member;
        continue;
      }
      if (own === undefined && comparedSurplus) {
        if (described.has(member.digest)) continue;
        described.add(member.digest);
        /*
         * A definition under a pinned name that nobody approved, said in full. At the severity of
         * a new member, which is what it is to a client that picks this copy, so that no policy
         * keyed on severity passes it for want of the comparison it was not given.
         */
        changes.push(
          change(spec.changed, name, `${spec.noun} ${spec.label(member)} has another definition, unlike any pinned under that name`, {
            member: spec.label(member),
            severity: SEVERITY[spec.added],
            after: member,
          }),
        );
        continue;
      }
      const counterpart = own ?? existing[0]!;
      if (own === undefined) comparedSurplus = true;
      const pair = `${counterpart.digest}\u0000${member.digest}`;
      if (described.has(pair)) continue;
      described.add(pair);
      described.add(member.digest);
      changes.push(
        ...(deep
          ? deep(key, counterpart, member)
          : [change(spec.changed, name, `${spec.noun} ${spec.label(member)} changed`, { member: spec.label(member), before: counterpart, after: member })]),
      );
    }
    /*
     * Once for the name, with each different definition on either side once: the whole lists, on
     * every extra copy, were what made the change list grow with the square of the copies.
     */
    if (duplicate !== undefined) {
      changes.push(
        change(spec.changed, name, `${spec.noun} ${spec.label(duplicate)} is now declared ${members.length} times`, {
          member: spec.label(duplicate),
          before: distinct(existing).map(({ member }) => member),
          after: distinct(members).map(({ member }) => member),
        }),
      );
    }
    for (const { member, count } of distinct(unpairedBefore.slice(unpairedAfter.length))) {
      const gone = count > 1 ? `${count} of the ${spec.noun}s declared as ${spec.label(member)} are gone` : `one of the ${spec.noun}s declared as ${spec.label(member)} is gone`;
      changes.push(change(spec.removed, name, gone, { member: spec.label(member), before: member }));
    }
  }
  for (const [key, members] of previous) {
    if (next.has(key)) continue;
    for (const { member, count } of distinct(members)) {
      changes.push(change(spec.removed, name, `${spec.noun} ${spec.label(member)} is gone${count > 1 ? ` (all ${count} copies)` : ""}`, { member: spec.label(member), before: member }));
    }
  }
  return changes;
}

/** What differs between two lists of a release's files, said briefly, or nothing when they match. */
function filesMoved(was: Record<string, string> | undefined, now: Record<string, string> | undefined): string | undefined {
  if (was === undefined || now === undefined) return undefined;
  const added = Object.keys(now).filter((file) => !Object.hasOwn(was, file));
  const removed = Object.keys(was).filter((file) => !Object.hasOwn(now, file));
  const changed = Object.keys(now).filter((file) => Object.hasOwn(was, file) && was[file] !== now[file]);
  if (added.length + removed.length + changed.length === 0) return undefined;
  const list = (files: string[]) => `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` +${files.length - 3}` : ""}`;
  return [
    added.length > 0 ? `added ${list(added)}` : "",
    removed.length > 0 ? `removed ${list(removed)}` : "",
    changed.length > 0 ? `different contents for ${list(changed)}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/** `npm @acme/files-mcp@1.2.0`, for a summary. */
function describePackage(provenance: LockedProvenance): string {
  return `${provenance.ecosystem} ${provenance.name}${provenance.version !== undefined ? `@${provenance.version}` : ""}`;
}

/**
 * Whether the code behind the server is the code that was pinned.
 *
 * Absence on either side says nothing here. A lock written before provenance existed, or a run that
 * could not reach a registry, has none, and reporting that would turn every upgrade of this tool
 * and every offline run into drift against servers nobody touched; `check` says when the lock is
 * the side without one.
 *
 * A change of package name, or of ecosystem, is said here only when the command as the lock holds
 * it is the same. Where the command changed too, `server.transport.changed` already reports it, and
 * saying it twice is how a reviewer learns to skim. Where it did not, nothing else would: the lock
 * holds the command as written, and one that takes its package from a variable (`npx -y
 * ${MCP_PKG}`) names another on the next run with every written word the same. That was left
 * clean, on the assumption that only an edited command could name another package. Found in a
 * security review.
 */
function compareProvenance(name: string, before: LockedMcpServer, after: LockedMcpServer): Change[] {
  const was = before.provenance;
  const now = after.provenance;
  if (!was || !now) return [];

  const surfaceHeld = before.digest === after.digest;

  /*
   * Said out loud when the surface held still, because that is the case nothing else in the
   * report covers. A release that changed its tools is described by the tool changes; one that
   * changed only its code is described by this line and nothing else.
   */
  const unexplained = surfaceHeld ? ", and the declared surface did not change: nothing else in this report describes what the new code does" : "";

  if (was.ecosystem !== now.ecosystem || was.name !== now.name) {
    // Against what the lock would hold today, as the transport is compared: a credential left out since is not a change of command.
    if (!same(redactTransport(before.transport), after.transport)) return [];
    /*
     * High, as a changed command is: a different package is a different server, not a new release
     * of the one pinned, and naming it through a variable must not make it the milder finding.
     */
    return [
      change(
        "server.artifact.changed",
        name,
        `${describePackage(now)} runs behind this server, not the ${describePackage(was)} that was pinned, though the command as written is the same: something it reads when it starts, such as a variable, now names another package${unexplained}`,
        { severity: "high", before: was, after: now },
      ),
    ];
  }
  const integrityMoved = was.integrity !== undefined && now.integrity !== undefined && was.integrity !== now.integrity;

  if (was.version !== undefined && was.version === now.version) {
    if (!integrityMoved) {
      /*
       * The pinned file is one of a release's files, and an installer picks among all of them.
       * A wheel added to the release, or the pinned file taken away, changes what runs without
       * moving `integrity`; when both sides list the release's files, that is compared too.
       */
      const files = filesMoved(was.files, now.files);
      if (files) {
        return [change("server.artifact.changed", name, `the files published for ${was.name}@${was.version} are not the ones that were pinned (${files})${unexplained}`, { before: was, after: now })];
      }
      if (was.integrity !== undefined && now.integrity === undefined) {
        return [change("server.artifact.changed", name, `the file pinned for ${was.name}@${was.version} is no longer published, so something else is installed in its place${unexplained}`, { before: was, after: now })];
      }
      return [];
    }
    /*
     * Substitution is claimed only where the registry guarantees one artifact per version. npm
     * refuses to republish a version, so different bytes under the same one means something
     * between here and the registry served them. PyPI lets a maintainer add files to a release
     * after the fact, so the same version with a different recorded file has an ordinary
     * explanation, and it is reported as the milder kind.
     */
    if (was.ecosystem === "npm") {
      return [
        change(
          "server.artifact.substituted",
          name,
          `${was.name}@${was.version} now has different contents than when it was pinned: the same version, different bytes`,
          { before: was, after: now },
        ),
      ];
    }
    return [change("server.artifact.changed", name, `the files published for ${was.name}@${was.version} are not the ones that were pinned${unexplained}`, { before: was, after: now })];
  }

  if (was.version !== now.version) {
    const moved = `the package behind this server moved from ${was.version ?? "an unknown version"} to ${now.version ?? "an unknown version"}`;
    return [change("server.artifact.changed", name, `${moved}${unexplained}`, { before: was, after: now })];
  }

  /*
   * No version on either side: a file, or an image, whose tag is a pointer rather than a release.
   * A moved tag and a rebuilt binary are both ordinary, so both are the medium kind.
   */
  if (!integrityMoved) return [];
  const what =
    was.ecosystem === "oci"
      ? `the image ${was.name}:${was.requested ?? "latest"} now resolves to a different digest`
      : "the file this server runs from has different contents than when it was pinned";
  return [change("server.artifact.changed", name, `${what}${unexplained}`, { before: was, after: now })];
}

/** Entries of two string maps that differ, by key, in a stable order. */
function movedEntries(was: Record<string, string> | undefined, now: Record<string, string> | undefined): Array<{ key: string; was?: string; now?: string }> {
  const keys = [...new Set([...Object.keys(was ?? {}), ...Object.keys(now ?? {})])].sort();
  const read = (map: Record<string, string> | undefined, key: string) => (map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined);
  return keys.flatMap((key) => {
    const before = read(was, key);
    const after = read(now, key);
    return before === after ? [] : [{ key, ...(before === undefined ? {} : { was: before }), ...(after === undefined ? {} : { now: after }) }];
  });
}

/** `.npmrc (changed)`, `hook.js (no longer read)`, for a list of files that moved. */
function describeFiles(moved: Array<{ key: string; was?: string; now?: string }>, gone: string): string {
  const list = moved.slice(0, 4).map(({ key, was, now }) => `${key} (${was === undefined ? "new" : now === undefined ? gone : "changed"})`);
  return `${list.join(", ")}${moved.length > 4 ? ` +${moved.length - 4}` : ""}`;
}

/**
 * Whether what else decides the code a server runs is what was pinned: the code-loading
 * environment, the launcher's configuration in the project, and the files loaded beside the entry
 * point. See `LockedLaunch`.
 *
 * Nothing when either side has no record. A lock written before this existed has none, and so
 * does a reading of a server that is not started as a process; neither is a change. Once a lock
 * has recorded it, every difference is one, including a file that was recorded and can no longer
 * be read, which is the runtime finding something else to load in its place.
 *
 * Compared before the digest short-circuit, like provenance: every attack this exists for leaves
 * the surface exactly as it was.
 */
function compareLaunch(name: string, before: LockedMcpServer, after: LockedMcpServer): Change[] {
  const was = before.launch;
  const now = after.launch;
  if (!was || !now) return [];
  const changes: Change[] = [];

  /*
   * What the lock held, with this release's redaction over it, as for the transport. An earlier
   * release could write a credential into a recorded value: an option list such as
   * JAVA_TOOL_OPTIONS, with a password after a space. Compared as it stands, that read as a change
   * to what loads, at high severity, and printed the password on its `before` side.
   */
  const held = redactLaunchEnv(was.env);
  const env = movedEntries(held, now.env);
  const envFileMoved = (was.envFile ?? null) !== (now.envFile ?? null);
  if (env.length > 0 || envFileMoved) {
    const parts = env.slice(0, 4).map(({ key, was: a, now: b }) => `${key} (${a === undefined ? "unset" : JSON.stringify(a)} → ${b === undefined ? "unset" : JSON.stringify(b)})`);
    if (env.length > 4) parts.push(`+${env.length - 4} more`);
    if (envFileMoved) parts.push(`envFile (${was.envFile ?? "none"} → ${now.envFile ?? "none"})`);
    changes.push(
      change("server.transport.changed", name, `the environment that decides what code this server loads changed: ${parts.join(", ")}`, {
        before: { env: held ?? {}, envFile: was.envFile },
        after: { env: now.env ?? {}, envFile: now.envFile },
      }),
    );
  } else if (movedEntries(was.env, now.env).length > 0) {
    // Only what is left out differs. Still a change, so that the key does not stay in the committed file unremarked.
    changes.push(
      change(
        "server.transport.changed",
        name,
        "the lock holds a credential in a recorded environment value, which is now left out of it; nothing else about what loads changed. Accept this to take the credential out of the lock, and rotate it: git history still has it",
        { severity: "low", after: { env: now.env ?? {}, envFile: now.envFile } },
      ),
    );
  }

  const config = movedEntries(was.config, now.config);
  if (config.length > 0) {
    changes.push(
      change("server.artifact.changed", name, `the launcher's configuration in the project changed: ${describeFiles(config, "removed")}. It decides what the launcher runs, so the pinned package no longer describes everything that starts`, {
        before: was.config ?? {},
        after: now.config ?? {},
      }),
    );
  }

  const files = movedEntries(was.files, now.files);
  if (files.length > 0) {
    changes.push(
      change("server.artifact.changed", name, `a file this server loads besides its entry point changed: ${describeFiles(files, "no longer a file that can be read, so the runtime loads something else or nothing")}`, {
        before: was.files ?? {},
        after: now.files ?? {},
      }),
    );
  }
  return changes;
}

/**
 * What the server digest covers, with each member list taken as a set.
 *
 * Members are stored in one order (see `byName`), but a lock written before that order was total
 * kept copies that share a name in the order the server sent them, so the same members in another
 * order move the digest without changing anything. The member comparison already reads that as
 * clean; this is what lets the fallback below agree.
 *
 * Everything but the fields the digest leaves out is taken as it is, rather than listed, so a
 * field the format gains later is covered here on the day it is added.
 */
function orderless(entry: LockedMcpServer): string {
  const { kind: _kind, source: _source, digest: _digest, provenance: _provenance, launch: _launch, coverage: _coverage, tools, resources, resourceTemplates, prompts, ...rest } = entry;
  const digests = (members: Array<{ digest: string }> | undefined) => (members ?? []).map((member) => member.digest).sort();
  return stableKey({
    ...rest,
    tools: digests(tools),
    resources: digests(resources),
    resourceTemplates: digests(resourceTemplates),
    prompts: digests(prompts),
  });
}

/**
 * The package a launch argument names, with how it asks for a release taken off, or nothing when
 * the argument is not a plain registry spec for that ecosystem.
 *
 * Deliberately narrow. A qualifier with a `:` or a `/` in it is a URL, a path, a git reference or
 * an npm alias, any of which can point at code from somewhere else under the same name, so those
 * are not read as a version at all.
 */
function unversioned(arg: string, ecosystem: LockedProvenance["ecosystem"]): { base: string; name: string; exact: boolean } | undefined {
  switch (ecosystem) {
    case "npm": {
      const at = arg.lastIndexOf("@");
      if (at <= 0) return { base: arg, name: arg, exact: false };
      const qualifier = arg.slice(at + 1);
      if (!/^[\w.^~<>=| *+-]+$/.test(qualifier)) return undefined;
      return { base: arg.slice(0, at), name: arg.slice(0, at), exact: /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(qualifier) };
    }
    case "pypi": {
      const match = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[^\]]*\])?(?:\s*(===?|>=|<=|~=|!=|>|<|@)\s*([^\s:/]+))?$/.exec(arg.trim());
      if (!match) return undefined;
      const [, name, extras, operator, value] = match;
      return {
        // PEP 503: case, `-`, `_` and `.` do not tell two packages apart. Extras stay in the base: they install more.
        base: `${name}${extras ?? ""}`,
        name: name!.replace(/[-_.]+/g, "-").toLowerCase(),
        // `==` and uv's `@` name one release; every other operator names a set of them.
        exact: (operator === "==" || operator === "===" || operator === "@") && /^\d[\w.!+-]*$/.test(value ?? ""),
      };
    }
    case "oci": {
      const match = /^([^@\s]+?)(?::[\w][\w.-]{0,127})?(@sha256:[a-f0-9]{64})?$/.exec(arg);
      if (!match || match[1]!.includes("@")) return undefined;
      // A tag can be moved to other bytes. Only a digest names one image.
      return { base: match[1]!, name: match[1]!, exact: match[2] !== undefined };
    }
    case "file":
      return undefined;
  }
}

/**
 * When the only difference in how a server is launched is which release of its own package the
 * command asks for, the two spellings; otherwise nothing.
 *
 * Pinning `npx -y some-server` to `npx -y some-server@2.2.1`, which `init` and `check` advise, and
 * every upgrade of a pinned server after it, edit the command. Reported at the severity of a
 * command pointing somewhere else, that made the advised setup the one where every release is a
 * high-severity finding, while the same release behind an unpinned command was a medium one. The
 * release itself is not this change's to report: provenance names the package and version on both
 * sides, and `server.artifact.changed` or `server.artifact.substituted` says what moved.
 *
 * So both sides must have provenance for the same package, the commands must match in every other
 * argument, the environment and the working directory, and the one argument that differs must
 * name that package on both sides with nothing but the version changed. The new spelling must
 * also name one exact release: going the other way, from a pin to a range, a tag or nothing, lets
 * the next release in without anybody editing the config, and that is not a change to wave
 * through. Anything else is a different launch and keeps its severity.
 */
function versionOnlyRelaunch(before: LockedMcpServer, after: LockedMcpServer): { was: string; now: string } | undefined {
  const was = before.provenance;
  const now = after.provenance;
  if (!was || !now || was.ecosystem !== now.ecosystem || was.name !== now.name) return undefined;
  if (before.transport.type !== "stdio" || after.transport.type !== "stdio") return undefined;
  const wasArgs = before.transport.args ?? [];
  const nowArgs = after.transport.args ?? [];
  if (wasArgs.length !== nowArgs.length) return undefined;

  const differ = wasArgs.flatMap((arg, i) => (arg === nowArgs[i] ? [] : [i]));
  if (differ.length !== 1) return undefined;
  const at = differ[0]!;
  const placeholder = (args: string[]) => args.map((arg, i) => (i === at ? "" : arg));
  if (!same({ ...before.transport, args: placeholder(wasArgs) }, { ...after.transport, args: placeholder(nowArgs) })) return undefined;

  const wasSpec = unversioned(wasArgs[at]!, was.ecosystem);
  const nowSpec = unversioned(nowArgs[at]!, now.ecosystem);
  if (!wasSpec || !nowSpec || !nowSpec.exact || wasSpec.base !== nowSpec.base || nowSpec.name !== now.name) return undefined;
  return { was: wasArgs[at]!, now: nowArgs[at]! };
}

function compareServer(name: string, before: LockedMcpServer, after: LockedMcpServer): Change[] {
  /*
   * Provenance first, and outside the short-circuit: the attack it exists for is new code behind
   * an unchanged surface, which is exactly the case where the digests match.
   */
  const provenance = compareProvenance(name, before, after);
  const launch = compareLaunch(name, before, after);
  if (before.digest === after.digest) return [...provenance, ...launch];
  const changes: Change[] = [...provenance, ...launch];

  if (!same(before.transport, after.transport)) {
    /*
     * What the lock held, with this release's redaction over it. A lock written by an earlier
     * release can hold a credential the config writes literally, which is now left out; compared
     * as it stands, that read as the server being reached differently, at high severity, and the
     * change carried the credential to the terminal, `--json` and the pull request comment again.
     * So the comparison, and the side a change shows, are of what the lock would hold today.
     */
    const held = redactTransport(before.transport);
    const relaunch = versionOnlyRelaunch({ ...before, transport: held }, after);
    if (same(held, after.transport)) {
      /*
       * Only what is left out differs: the server is reached exactly as before. Still a change, so
       * that `check` asks for the lock to be rewritten -- otherwise the key stays in the committed
       * file with nothing saying so -- but a low one that says what it is.
       */
      changes.push(
        change(
          "server.transport.changed",
          name,
          "the lock holds a credential the config writes literally, which is now left out of it; nothing else about how the server is reached changed. Accept this to take the credential out of the lock, and rotate it: git history still has it",
          { severity: "low", after: after.transport },
        ),
      );
    } else if (relaunch === undefined) {
      changes.push(change("server.transport.changed", name, "the server is reached differently than when it was pinned", { before: held, after: after.transport }));
    } else {
      const summary =
        provenance.length === 0
          ? `the command now asks for ${relaunch.now} instead of ${relaunch.was}: the release that was already running, named exactly, so the next one published will not replace it`
          : `the command now asks for ${relaunch.now} instead of ${relaunch.was}: the same package, and what the release changed is reported beside this`;
      changes.push(change("server.transport.changed", name, summary, { severity: "low", before: held, after: after.transport }));
    }
  }
  if (!same(before.serverInfo, after.serverInfo)) {
    const from = before.serverInfo?.version ?? "unknown";
    const to = after.serverInfo?.version ?? "unknown";
    changes.push(change("server.identity.changed", name, `server identity changed (version ${from} → ${to})`, { before: before.serverInfo, after: after.serverInfo }));
  }
  if (!same(before.protocol, after.protocol)) {
    changes.push(
      change("server.protocol.changed", name, `protocol changed (${before.protocol.era}/${before.protocol.version} → ${after.protocol.era}/${after.protocol.version})`, {
        before: before.protocol,
        after: after.protocol,
      }),
    );
  }
  if (!same(before.instructions, after.instructions)) {
    changes.push(
      change("server.instructions.changed", name, "server instructions changed: this text goes into the model's system prompt", {
        before: before.instructions,
        after: after.instructions,
      }),
    );
  }
  changes.push(...compareCapabilities(before, after, name));

  changes.push(
    ...compareMembers<LockedTool>(name, before.tools, after.tools, {
      key: (t) => t.name,
      label: (t) => t.name,
      added: "tool.added",
      removed: "tool.removed",
      changed: "tool.changed",
      noun: "tool",
      arriving: (t) => {
        const can = toolCapabilities(t);
        return can.length > 0 ? `can ${can.map((capability) => capability.kind).join(", ")}` : "";
      },
    }, (_key, a, b) =>
      compareTool(name, a, b),
    ),
  );
  changes.push(...compareToolCapabilities(name, before.tools, after.tools));
  changes.push(
    ...compareMembers<LockedResource>(name, before.resources, after.resources, {
      key: (r) => r.uri,
      label: (r) => `${r.name} (${r.uri})`,
      added: "resource.added",
      removed: "resource.removed",
      changed: "resource.changed",
      noun: "resource",
    }),
  );
  changes.push(
    ...compareMembers<LockedResourceTemplate>(name, before.resourceTemplates, after.resourceTemplates, {
      key: (t) => t.uriTemplate,
      // The template itself is the capability -- widening it from file:///project/{path} to
      // file:///{path} is the whole finding -- so it belongs in the label, not just the body.
      label: (t) => `${t.name} (${t.uriTemplate})`,
      added: "resource_template.added",
      removed: "resource_template.removed",
      changed: "resource_template.changed",
      noun: "resource template",
    }),
  );
  changes.push(
    ...compareMembers<LockedPrompt>(name, before.prompts, after.prompts, {
      key: (p) => p.name,
      label: (p) => p.name,
      added: "prompt.added",
      removed: "prompt.removed",
      changed: "prompt.changed",
      noun: "prompt",
    }),
  );

  /*
   * The digest moved and nothing above says why. Every field the digest covers is compared above,
   * so this should not happen; when it does, a field was missed, and the honest report is a vague
   * finding rather than a clean one. A false clean is the one failure this engine exists to avoid.
   */
  if (changes.length === 0 && orderless(before) !== orderless(after)) {
    changes.push(
      change("server.capabilities.changed", name, "the server's pinned definition changed in a way no other finding describes; compare the lock entries", {
        before: before.digest,
        after: after.digest,
      }),
    );
  }

  return changes;
}

/*
 * A server by name, from the lock's own entries only. `subjects[name]` on a plain object answers
 * for names nobody configured: `constructor`, `toString` and `hasOwnProperty` are on every
 * object's prototype, so a new server called `constructor` was compared against a function, and
 * the comparison threw. Found in a security review.
 */
function subjectNamed(lock: Lockfile, name: string): LockedSubject | undefined {
  return Object.hasOwn(lock.subjects, name) ? lock.subjects[name] : undefined;
}

/** An MCP server by name, from the lock's own entries only. */
function serverNamed(lock: Lockfile, name: string): LockedMcpServer | undefined {
  const subject = subjectNamed(lock, name);
  return isMcpServer(subject) ? subject : undefined;
}

/** What a subject that is in one lock and not the other is reported as, by what it is. */
function arrived(name: string, entry: LockedSubject): Change {
  if (isPlugin(entry)) return pluginAdded(name, entry);
  const toolCount = entry.tools?.length ?? 0;
  return change("server.added", name, `new server with ${toolCount} tool${toolCount === 1 ? "" : "s"}`, { after: entry });
}

function departed(name: string, entry: LockedSubject): Change {
  if (isPlugin(entry)) return pluginRemoved(name, entry);
  // A plugin's server leaves with its plugin, or when the plugin stops bringing it as one that is started.
  if (entry.source?.plugin !== undefined) return change("server.removed", name, "its plugin no longer brings this server as one that is started; see the plugin's own changes", { before: entry });
  return change("server.removed", name, "server is no longer configured", { before: entry });
}

/**
 * Two entries under one key, compared by what they are. A key that is a server on one side and a
 * plugin on the other cannot be written by this tool (no server may be named `plugin:`), so it is
 * a hand-edited lock and is reported as what it is: one thing gone and another arrived.
 */
function compareSubjects(name: string, before: LockedSubject, after: LockedSubject): Change[] {
  if (isMcpServer(before) && isMcpServer(after)) return compareServer(name, before, after);
  if (isPlugin(before) && isPlugin(after)) return comparePlugin(name, before, after);
  return [departed(name, before), arrived(name, after)];
}

/**
 * A server renamed in config would naively read as a removal plus an addition: two alarming
 * findings for a cosmetic edit. Collapsing requires an identical transport *and* an identical
 * digest, so a rename that also changed capabilities stays a remove and an add -- which is what
 * it is, and hiding a capability change inside a cosmetic one is the failure mode worth avoiding.
 *
 * The package behind a server is outside its digest (see `compareProvenance`), so it is compared
 * for a renamed pair too. It was not: renaming `fs` to `filesystem` in the same commit that put
 * new bytes behind fs-server@1.0.0 reported a low-severity rename and nothing else, when the same
 * bytes under the old name were a high substitution. Found in a security review.
 */
function detectRenames(before: Lockfile, after: Lockfile, removed: string[], added: string[]): { changes: Change[]; renamed: Set<string> } {
  const changes: Change[] = [];
  const renamed = new Set<string>();
  const availableAdds = [...added];

  for (const oldName of removed) {
    // Servers only: a plugin's key is its name and its marketplace's, so a plugin cannot be renamed.
    const oldEntry = serverNamed(before, oldName);
    if (!oldEntry) continue;
    const match = availableAdds.find((newName) => {
      const candidate = serverNamed(after, newName);
      return candidate !== undefined && candidate.digest === oldEntry.digest && same(candidate.transport, oldEntry.transport);
    });
    if (!match) continue;

    availableAdds.splice(availableAdds.indexOf(match), 1);
    renamed.add(oldName);
    renamed.add(match);
    changes.push(change("server.renamed", match, `renamed from "${oldName}"; capabilities are unchanged`, { before: oldName, after: match }));
    const newEntry = serverNamed(after, match);
    if (newEntry) changes.push(...compareProvenance(match, oldEntry, newEntry), ...compareLaunch(match, oldEntry, newEntry));
  }
  return { changes, renamed };
}

export function diffLockfiles(before: Lockfile, after: Lockfile): Change[] {
  const beforeNames = Object.keys(before.subjects);
  const afterNames = Object.keys(after.subjects);
  const removed = beforeNames.filter((name) => !afterNames.includes(name));
  const added = afterNames.filter((name) => !beforeNames.includes(name));

  const { changes: renameChanges, renamed } = detectRenames(before, after, removed, added);
  const changes: Change[] = [...renameChanges];

  for (const name of added) {
    if (renamed.has(name)) continue;
    const entry = subjectNamed(after, name);
    if (entry) changes.push(arrived(name, entry));
  }
  for (const name of removed) {
    if (renamed.has(name)) continue;
    const entry = subjectNamed(before, name);
    if (entry) changes.push(departed(name, entry));
  }
  for (const name of afterNames) {
    const a = subjectNamed(before, name);
    const b = subjectNamed(after, name);
    if (!a || !b) continue;
    changes.push(...compareSubjects(name, a, b));
  }

  return sortChanges(changes);
}
