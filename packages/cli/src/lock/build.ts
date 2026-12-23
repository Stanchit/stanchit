/** Turning a captured surface into the entry that goes in `mcp.lock`. */
import { byName, lockPrompt, lockResource, lockResourceTemplate, lockTool } from "@stanchit/core/lock/members";
import { lockTransport } from "@stanchit/core/lock/transport";
import type { ConfiguredServer } from "../config/types";
import type { CapturedSurface } from "../mcp/types";
import { digest, toJson } from "./canonical";
import type { LockedMcpServer, LockPolicy } from "./types";

// Moved to @stanchit/core, so an agent checking its live tools builds the digests the lock holds.
export { lockIcons } from "@stanchit/core/lock/members";
/*
 * Moved to @stanchit/core, so the control plane, reading a repository's config files from their
 * text, writes a server's transport down as the lock does.
 */
export { lockTransport };

export function buildLockedServer(server: ConfiguredServer, surface: CapturedSurface, policy?: LockPolicy): LockedMcpServer {
  const ignoredMeta = policy?.ignoreMetaPrefixes ?? [];

  // Sorted once locked, so copies that share a name and a URI are ordered by what they lock: see byName.
  const tools = byName(surface.tools.map((tool) => lockTool(tool, ignoredMeta)));
  const resources = byName(surface.resources.map((resource) => lockResource(resource, ignoredMeta)));
  const resourceTemplates = byName(surface.resourceTemplates.map((template) => lockResourceTemplate(template, ignoredMeta)));
  const prompts = byName(surface.prompts.map((prompt) => lockPrompt(prompt, ignoredMeta)));

  const entry = {
    // The client by its own name, whether its config defines the server or a plugin it enables brings it. See LOCK_CLIENTS.
    source: { ...server.source },
    transport: lockTransport(server),
    protocol: surface.protocol,
    serverInfo: surface.serverInfo,
    capabilities: surface.capabilities,
    instructions: surface.instructions,
    tools: tools.length > 0 ? tools : undefined,
    resources: resources.length > 0 ? resources : undefined,
    resourceTemplates: resourceTemplates.length > 0 ? resourceTemplates : undefined,
    prompts: prompts.length > 0 ? prompts : undefined,
  };

  /*
   * The server digest deliberately leaves out `source`: moving a server between config files is
   * not a capability change, and breaking the digest for it would make a file reorganisation
   * look like a security event. Members contribute their digests rather than their full bodies,
   * so the cost of sealing a large server stays linear.
   */
  const covered = {
    transport: entry.transport,
    protocol: entry.protocol,
    serverInfo: entry.serverInfo,
    capabilities: entry.capabilities,
    instructions: entry.instructions,
    tools: tools.map((tool) => tool.digest),
    resources: resources.map((resource) => resource.digest),
    resourceTemplates: resourceTemplates.map((template) => template.digest),
    prompts: prompts.map((prompt) => prompt.digest),
  };

  // Outside the digest: how much was seen is not part of what was seen, nor which credential saw it.
  return {
    kind: "mcp-server",
    ...entry,
    ...(server.profile ? { credential: { server: server.profile.server, profile: server.profile.name } } : {}),
    ...(surface.coverage ? { coverage: surface.coverage } : {}),
    digest: digest(toJson(covered)),
  };
}
