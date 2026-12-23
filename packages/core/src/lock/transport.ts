/**
 * A configured server's transport as `mcp.lock` writes it. Here rather than in the CLI so that the
 * control plane, reading a repository's config files from their text, writes down the same thing
 * the CLI pins for them.
 */
import type { ConfiguredServer } from "../config/types";
import { redactArgs, redactCommand, redactCwd } from "./credentials";
import { sanitizeUrl } from "./normalize";
import type { LockedTransport } from "./types";

/**
 * What a server is reached by, written down without the credentials used to reach it.
 *
 * Environment values and header values were never stored, only their names, and a URL loses its
 * query and fragment. `args` were stored expanded, which undid all of that: a config keeps a
 * secret out of the repository by writing `--token=${API_KEY}`, and this wrote the expanded value
 * into `mcp.lock`, which is the file the README tells you to commit.
 *
 * So the configured form is what gets written down -- `${API_KEY}`, the thing the author chose to
 * put in version control -- while the expanded form is only ever used to start the process. A
 * config that changes which variable it reads is still drift, and is still visible.
 */
export function lockTransport(server: ConfiguredServer): LockedTransport {
  const { transport } = server;
  if (transport.type === "stdio") {
    // A credential written literally in the config is left out too, wherever it sits; see redactArgs.
    const command = redactCommand(transport.asWritten?.command ?? transport.command);
    const args = redactArgs(transport.asWritten?.args ?? transport.args);
    const cwd = transport.asWritten ? transport.asWritten.cwd : transport.cwd;
    return {
      type: "stdio",
      command,
      args: args.length > 0 ? args : undefined,
      envKeys: Object.keys(transport.env).length > 0 ? Object.keys(transport.env).sort() : undefined,
      cwd: cwd === undefined ? undefined : redactCwd(cwd),
    };
  }
  const headerKeys = Object.keys(transport.headers);
  return {
    type: transport.type,
    url: sanitizeUrl(transport.asWritten?.url ?? transport.url),
    headerKeys: headerKeys.length > 0 ? headerKeys.sort() : undefined,
  };
}
