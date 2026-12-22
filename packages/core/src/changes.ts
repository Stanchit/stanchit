/**
 * The change taxonomy: the one vocabulary the collector, the API, the dashboard and every
 * customer's SARIF consumer share.
 *
 * It lives here rather than in the CLI because it is a contract across process boundaries. A
 * collector on an old version reports a kind the server has to understand, and a renamed kind
 * breaks a SARIF rule id somebody has already suppressed. Renaming one is a major version.
 */

export const CHANGE_KINDS = [
  "server.added",
  "server.removed",
  "server.renamed",
  "server.transport.changed",
  "server.identity.changed",
  /*
   * Two kinds rather than one, because they call for opposite defaults.
   *
   * A version moving is the ordinary life of a dependency: most of them are patch releases that
   * nobody needs to read, and a policy blocking on them would fail every build in the week a
   * popular package ships. A version *not* moving while its contents do has no innocent
   * explanation -- a registry or mirror serving different bytes under a published version, or an
   * image tag repointed -- and that one should stop a build on the default policy.
   */
  "server.artifact.changed",
  "server.artifact.substituted",
  "server.protocol.changed",
  "server.instructions.changed",
  "server.capabilities.widened",
  "server.capabilities.narrowed",
  "server.capabilities.changed",
  "tool.added",
  "tool.removed",
  "tool.description.changed",
  "tool.input_schema.widened",
  "tool.input_schema.narrowed",
  "tool.input_schema.changed",
  "tool.output_schema.changed",
  "tool.behavior.escalated",
  "tool.behavior.relaxed",
  "tool.header_params.changed",
  "tool.capability.gained",
  "tool.changed",
  "resource.added",
  "resource.removed",
  "resource.changed",
  "resource_template.added",
  "resource_template.removed",
  "resource_template.changed",
  "prompt.added",
  "prompt.removed",
  "prompt.changed",
  /*
   * A plugin a project's settings enable. Its files are pinned by hash, so a change names the file
   * (`member`) rather than the lines. Which of the three file kinds a change is depends on what the
   * file does, by its path in the plugin; see `pluginFileRole`.
   */
  "plugin.added",
  "plugin.removed",
  "plugin.source.changed",
  "plugin.context.changed",
  "plugin.code.changed",
  "plugin.file.changed",
] as const;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

/**
 * Ranking only. Every kind is drift; severity decides what a reviewer reads first, what SARIF
 * level an AppSec tool shows, and which changes a policy can be set to block. "high" is reserved
 * for shapes an attacker would use -- text that reaches the model, a widened input, a new power --
 * so that it keeps meaning something.
 */
export const SEVERITIES = ["high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const SEVERITY: Record<ChangeKind, Severity> = {
  "server.added": "medium",
  "server.removed": "low",
  "server.renamed": "low",
  "server.transport.changed": "high",
  "server.identity.changed": "medium",
  "server.artifact.changed": "medium",
  "server.artifact.substituted": "high",
  "server.protocol.changed": "medium",
  "server.instructions.changed": "high",
  "server.capabilities.widened": "medium",
  "server.capabilities.narrowed": "low",
  "server.capabilities.changed": "medium",
  "tool.added": "high",
  "tool.removed": "low",
  "tool.description.changed": "high",
  "tool.input_schema.widened": "high",
  "tool.input_schema.narrowed": "low",
  "tool.input_schema.changed": "medium",
  "tool.output_schema.changed": "medium",
  "tool.behavior.escalated": "high",
  "tool.behavior.relaxed": "low",
  "tool.header_params.changed": "high",
  /*
   * Severity is set per change rather than read from here: what a tool gained decides it. A
   * `command` argument is not the same finding as a `url` one, and flattening both to one number
   * is how "accepts input it did not before" came to describe arbitrary command execution.
   */
  "tool.capability.gained": "high",
  "tool.changed": "medium",
  "resource.added": "medium",
  "resource.removed": "low",
  "resource.changed": "medium",
  "resource_template.added": "high",
  "resource_template.removed": "low",
  "resource_template.changed": "high",
  "prompt.added": "medium",
  "prompt.removed": "low",
  "prompt.changed": "medium",
  "plugin.added": "medium",
  "plugin.removed": "low",
  // The marketplace or the entry points somewhere else: a different plugin, as a transport change is a different server. Or the same files arrive in different npm or archive bytes.
  "plugin.source.changed": "high",
  // A skill, command, agent or output style, added, changed or removed: text the model is given.
  "plugin.context.changed": "high",
  // A hook, an MCP or LSP definition, a monitor, an executable or a skill's script, added, changed or removed: code that runs.
  "plugin.code.changed": "high",
  // Anything else added, changed or removed.
  "plugin.file.changed": "low",
};

export const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/** One change, as the collector reports it and as the dashboard renders it. */
export interface Change {
  kind: ChangeKind;
  severity: Severity;
  /** The subject's key in the lock: a server's name, or `plugin:<name>@<marketplace>`. */
  server: string;
  /** Tool, resource, template or prompt name, or a plugin's file path, where the change is scoped to one. */
  member?: string;
  /** One line, written for a reviewer who has not read the lockfile. */
  summary: string;
  before?: unknown;
  after?: unknown;
}

/** Whether a change is about a plugin rather than an MCP server. */
export function isPluginChange(kind: ChangeKind): boolean {
  return kind.startsWith("plugin.");
}

export function sortChanges(changes: Change[]): Change[] {
  return [...changes].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.server.localeCompare(b.server) ||
      (a.member ?? "").localeCompare(b.member ?? "") ||
      a.kind.localeCompare(b.kind),
  );
}

/**
 * Which servers moved without shipping anything.
 *
 * A surface that changes alongside a version bump is a release: somebody published something,
 * and the change is attributable to it. A surface that changes while the version stays exactly
 * where it was is the opposite, and it is the shape this product exists for: the same package,
 * the same version, a different set of instructions reaching the model.
 *
 * Both halves are already recorded. `server.identity.changed` carries the version move, so the
 * signal is the *absence* of one beside other changes, and a reviewer currently has to notice a
 * thing that is not there. This names it so a report can say it out loud.
 *
 * It lives beside the taxonomy rather than in the engine because it reasons about a list of
 * changes and nothing else: the dashboard asks the same question and has no business depending
 * on a diff engine to do it.
 *
 * Only a server with a surface this run captured can have changed without shipping. A new server
 * that could not be audited arrives as `server.added` with nothing behind it, and one that is
 * gone has nothing now; both were listed as having changed without a release, which describes a
 * surface nobody saw.
 *
 * Nor is a transport change the engine reports at low severity: a command that now names an exact
 * release of its own package, or a lock losing a credential that is now left out of it. That is
 * the config or the lock moving, not the server. And a version is
 * shipped when the package behind the server moved to another one, whatever `serverInfo` says,
 * since plenty of servers report a version that never changes.
 */
export function serversThatShippedNothing(changes: readonly Change[]): string[] {
  const moved = new Set<string>();
  const versioned = new Set<string>();
  for (const change of changes) {
    // A plugin has no version beside its files to have shipped; this is about servers.
    if (isPluginChange(change.kind)) continue;
    const uncaptured = change.kind === "server.removed" || (change.kind === "server.added" && change.after === undefined);
    const relaunch = change.kind === "server.transport.changed" && change.severity === "low";
    if (!uncaptured && !relaunch) moved.add(change.server);
    if (change.kind === "server.identity.changed" || releaseMoved(change)) versioned.add(change.server);
  }
  return [...moved].filter((server) => !versioned.has(server)).sort();
}

function releaseMoved(change: Change): boolean {
  if (change.kind !== "server.artifact.changed") return false;
  const version = (side: unknown) => (typeof side === "object" && side !== null && "version" in side && typeof side.version === "string" ? side.version : undefined);
  const was = version(change.before);
  const now = version(change.after);
  return was !== undefined && now !== undefined && was !== now;
}
