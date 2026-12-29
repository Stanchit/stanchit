/**
 * The servers one config file's map defines, as `device push` sends them: described and never
 * started. A person's own files and the project files an agent's session ran under are both read
 * through here, so a server means the same wherever it was found.
 */
import { accessHints, type AccessHints } from "@stanchit/core/config/access";
import { hasControl } from "../lib/controls";
import { lockTransport } from "../lock/build";
import type { LockedTransport } from "../lock/types";
import { CLIENT_MAP_KEY, declaredTransport, readServerEntries } from "./parsers";
import type { ConfiguredServer } from "./types";

export interface DescribedServer {
  name: string;
  transport: LockedTransport;
  /** What the config says it reaches beyond that, for a control plane's access map. */
  access?: AccessHints;
}

/** An entry that names no server that can be described, or one a control plane would refuse. */
export interface Undescribed {
  name: string;
  reason: string;
}

/**
 * As written, nothing expanded: `${API_KEY}` stays a placeholder, and a server the CLI would not
 * start for want of a variable, or for a `headersHelper`, is still described, since what decides
 * that is the environment it would start in, which this never does. `core`'s `configuredServers`
 * reads a repository's files for the control plane the same way. `targets` says where its variables
 * point too (`--targets`).
 */
export function describeServers(map: unknown, source: ConfiguredServer["source"], options: { targets: boolean } = { targets: false }): { servers: DescribedServer[]; undescribed: Undescribed[] } {
  const servers: DescribedServer[] = [];
  const undescribed: Undescribed[] = [];
  for (const entry of readServerEntries(map, CLIENT_MAP_KEY[source.client], source.client)) {
    const declared = "entry" in entry ? declaredTransport(entry.entry) : { unsupported: "unsupported" in entry ? entry.unsupported : entry.invalid };
    if ("unsupported" in declared) {
      undescribed.push({ name: entry.name, reason: `was not read: ${declared.unsupported}` });
      continue;
    }
    const transport = lockTransport({ name: entry.name, source: { ...source }, transport: declared.transport });
    /*
     * A control plane refuses a line break or other control character in anything a page or an
     * allowlist writes out, and refuses the whole report with it. One such server is named by its
     * reader rather than being a report that never arrives.
     */
    if (hasControl(entry.name) || holdsControl(transport)) {
      undescribed.push({ name: entry.name, reason: CONTROL_REASON });
      continue;
    }
    const access = accessHints(declared.transport, options);
    servers.push({ name: entry.name, transport, ...(access === undefined ? {} : { access }) });
  }
  return { servers, undescribed };
}

export const CONTROL_REASON = "has a line break or other control character in its name or definition, which a control plane refuses, so it was not sent";

/** Whether any string inside a transport holds one. */
function holdsControl(value: unknown): boolean {
  if (typeof value === "string") return hasControl(value);
  if (Array.isArray(value)) return value.some(holdsControl);
  if (typeof value === "object" && value !== null) return Object.values(value).some(holdsControl);
  return false;
}
