/**
 * How Claude Code names an MCP tool, `mcp__<server>__<tool>`, and how such a name is put back to the
 * server it is for. The session-log reader (`usage/`) and the runtime hook (`hook/`) both read names
 * written this way, so they read them with the same code.
 */

/**
 * How Claude Code writes a server's name into its tools' names (`Ln` in its bundle): every character
 * but ASCII letters, digits, `_` and `-` becomes `_`, and for a claude.ai connector (`claude.ai
 * Notion`) runs of `_` become one and none is left at either end. A plugin's server is named
 * `plugin:<plugin>:<server>`, so it is written `plugin_<plugin>_<server>`. The tool's own name is
 * written the same way, which is why a tool is sent as the log writes it.
 */
export function claudeCodeName(name: string): string {
  const written = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return name.startsWith("claude.ai ") ? written.replace(/_+/g, "_").replace(/^_|_$/g, "") : written;
}

/**
 * A tool's own name as Claude Code writes it, which is how a called name arrives: what a server
 * declares as `files.read` is called `files_read`. The control plane compares both sides in this form
 * (`loggedName` there); a name already in it is unchanged.
 */
export function loggedToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Puts a joined name back to the server it is for, from the servers a session had by their names in
 * their config. The server is matched by its whole written prefix, the longest first, never split at
 * the first `__`: a tool's own name can hold `__` (a gateway's `stripe__charge` is
 * `mcp__gateway__stripe__charge`). A prefix two servers' names are written as is neither's.
 */
export function claudeCodeMatcher<T>(servers: Iterable<[string, T]>): (name: string) => { found: T; tool: string } | undefined {
  const written = new Map<string, T | null>();
  for (const [name, found] of servers) written.set(claudeCodeName(name), written.has(claudeCodeName(name)) ? null : found);
  const prefixes = [...written].map(([name, found]) => ({ prefix: `mcp__${name}__`, found })).sort((a, b) => b.prefix.length - a.prefix.length);
  return (name) => {
    const match = prefixes.find(({ prefix }) => name.length > prefix.length && name.startsWith(prefix));
    return match !== undefined && match.found !== null ? { found: match.found, tool: name.slice(match.prefix.length) } : undefined;
  };
}

/**
 * The project `~/.claude.json` keeps a folder's servers under: the folder it keys that `at` is, or is
 * under, the longest first (Claude Code keys a project by its repository's root). Both are written
 * with the home directory as `~`. `projects` is sorted longest first.
 */
export function claudeProjectOf(projects: readonly string[], at: string): string | undefined {
  return projects.find((key) => at === key || at.startsWith(key.endsWith("/") ? key : `${key}/`));
}
