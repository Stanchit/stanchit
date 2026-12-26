/**
 * A bill of materials of what a lock pins, written as CycloneDX 1.6 JSON.
 *
 * Security and compliance teams already keep SBOMs, and their tools already read CycloneDX. An
 * export in that format puts the MCP servers and plugins a project's agents can reach into the
 * systems that track the rest of its dependencies, with no integration of ours. The collector
 * writes one from a committed `mcp.lock` and the control plane from an organization's approvals;
 * both call this, so the same entries give the same bytes.
 *
 * What maps where:
 * - A stdio MCP server is a component of type `application`, named for the package it runs when
 *   provenance says which, with that package's purl, and for its key otherwise. An npm scope is the
 *   component's `group`, as CycloneDX splits it: `@acme/server` is group `@acme`, name `server`.
 * - A remote MCP server is a service, with its address as its endpoint. It is outside the trust
 *   boundary by definition: somebody else runs it.
 * - A plugin is a component holding each of its files as a component of type `file`, and depends
 *   on the servers it brings.
 * - An agreement in `unaudited` is listed too, marked `stanchit:unaudited`: a BOM that left out
 *   what was knowingly not audited would understate what runs.
 * - Advisories given with an entry are vulnerabilities that affect it, an unaudited entry's as
 *   well as a pinned one's: not auditing a server does not make its advisories go away.
 *
 * Only a hash a registry gives for the exact bytes it serves goes in `hashes`: npm's
 * `dist.integrity`, a PyPI file's sha256, an OCI manifest digest, an archive's sha256. A file pin
 * here reads CRLF as LF in text that is not a shell script, so it is not the hash of the file's
 * bytes, and a scanner comparing it as one would report a mismatch that is not there. Those are
 * properties (`stanchit:digest`) instead.
 *
 * Nothing here is new information: every value is already in the lock, where credentials were
 * redacted before it was written. There is no timestamp unless one is asked for, and the serial
 * number is derived from the content, so exporting the same lock twice writes the same bytes and a
 * diff of two BOMs shows only what changed.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { describeMarketplace } from "../diff/plugins";
import type { LockedLaunch, LockedMcpServer, LockedPlugin, LockedProvenance, LockedSource, LockedSubject, LockedTransport, LockedUnaudited, Lockfile } from "../lock/types";
import { isPluginServerKey, PLUGIN_KEY_PREFIX, pluginOfServerKey } from "../lock/types";
import { pluginFileRole } from "../plugins/paths";
import { pluginId } from "../policy/model";
import type { Advisory, AdvisorySeverity } from "../risk/advisories";
import { advisoryUrl } from "../risk/advisories";

export const BOM_SPEC_VERSION = "1.6";

/**
 * Where an organization stands on an entry. A lock has no such state: everything in it was accepted
 * in review. `retired` is a server approved once and since taken out of use, which is not the same
 * as `denied`, a server that was never allowed.
 */
export type BomDecision = "approved" | "pending" | "denied" | "retired";

/** One pinned server or plugin. A key can appear more than once, with different surfaces: once per distinct surface. */
export interface BomEntry {
  /** In a lock, its key in `subjects`; in the control plane, its identity key. */
  key: string;
  subject: LockedSubject;
  decision?: BomDecision;
  /** The projects it is pinned in, by name. */
  projects?: readonly string[];
  /** Known advisories for the release it runs. */
  advisories?: readonly Advisory[];
}

/** A server or plugin agreed to go unaudited: configured, so it runs, but nothing about it is pinned. */
export interface BomUnaudited {
  key: string;
  record: LockedUnaudited;
  projects?: readonly string[];
  /**
   * Known advisories for the release it runs, where whoever writes the BOM could tell which: the
   * control plane looks them up for what a reading names. A lock keeps none, so a BOM from a lock
   * has none here.
   */
  advisories?: readonly Advisory[];
}

export interface BomInput {
  entries: readonly BomEntry[];
  unaudited?: readonly BomUnaudited[];
}

export interface BomOptions {
  /** What wrote the BOM: the collector, or the control plane, and its version. */
  tool: { name: string; version: string };
  /** What the BOM describes: a project or an organization. Absent, nothing is named as its root. */
  subject?: { name: string; version?: string };
  /** ISO 8601. Absent by default, so the same input always writes the same bytes. */
  timestamp?: string;
}

/** What a lock holds, as the input `cyclonedx` reads. */
export function bomInputFromLock(lock: Pick<Lockfile, "subjects" | "unaudited">): BomInput {
  return {
    entries: Object.entries(lock.subjects).map(([key, subject]) => ({ key, subject })),
    unaudited: Object.entries(lock.unaudited ?? {}).map(([key, record]) => ({ key, record })),
  };
}

interface Property {
  name: string;
  value: string;
}

interface Hash {
  alg: string;
  content: string;
}

type Json = Record<string, unknown>;

/** One component or service, before the dependency graph and the vulnerabilities are worked out. */
interface Item {
  ref: string;
  key: string;
  plugin: boolean;
  /** The plugin key of the plugin that brings this server, if one does. */
  broughtBy?: string;
  component?: Json;
  service?: Json;
  advisories: readonly Advisory[];
}

/** Fixed, so the serial number of a BOM depends on its content alone. */
const SERIAL_NAMESPACE = "c7c342f4-183a-457b-a68d-d0b7078cf830";

const SEVERITY: Record<AdvisorySeverity, string> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  low: "low",
  unrated: "unknown",
};

const HEX_LENGTH: Record<string, number> = { "1": 40, "256": 64, "384": 96, "512": 128 };

/** The BOM, as the JSON text to write: two-space indented, with a final newline. */
export function cyclonedx(input: BomInput, options: BomOptions): string {
  const drafts = [
    ...[...input.entries].sort((a, b) => compare(a.key, b.key) || compare(a.subject.digest, b.subject.digest)).map((entry) => ({
      base: entry.key,
      digest: entry.subject.digest as string | undefined,
      build: (ref: string) => fromEntry(entry, ref),
    })),
    ...[...(input.unaudited ?? [])].sort((a, b) => compare(a.key, b.key)).map((unaudited) => ({
      base: `unaudited:${unaudited.key}`,
      digest: undefined,
      build: (ref: string) => fromUnaudited(unaudited, ref),
    })),
  ];
  const shared = new Map<string, number>();
  for (const draft of drafts) shared.set(draft.base, (shared.get(draft.base) ?? 0) + 1);
  const used = new Set<string>();
  const items = drafts.map((draft) => draft.build(uniqueRef(draft.base, draft.digest, shared.get(draft.base)! > 1, used)));
  const rootRef = options.subject === undefined ? undefined : uniqueRef("root", undefined, false, used);

  const components = items.filter((item) => item.component !== undefined).sort((a, b) => compare(a.ref, b.ref)).map((item) => item.component!);
  const services = items.filter((item) => item.service !== undefined).sort((a, b) => compare(a.ref, b.ref)).map((item) => item.service!);
  const dependencies = dependencyGraph(items, rootRef);
  const vulnerabilities = vulnerabilitiesOf(items, used);

  const metadata: Json = {
    ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
    tools: { components: [{ type: "application", name: options.tool.name, version: options.tool.version }] },
    ...(options.subject === undefined
      ? {}
      : {
          component: {
            type: "application",
            "bom-ref": rootRef,
            name: options.subject.name,
            ...(options.subject.version === undefined ? {} : { version: options.subject.version }),
          },
        }),
  };
  const body: Json = {
    metadata,
    ...(components.length > 0 ? { components } : {}),
    ...(services.length > 0 ? { services } : {}),
    ...(dependencies.length > 0 ? { dependencies } : {}),
    ...(vulnerabilities.length > 0 ? { vulnerabilities } : {}),
  };
  const head = { bomFormat: "CycloneDX", specVersion: BOM_SPEC_VERSION };
  const serialNumber = `urn:uuid:${uuidV5(JSON.stringify({ ...head, ...body }))}`;
  return `${JSON.stringify({ ...head, serialNumber, version: 1, ...body }, null, 2)}\n`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * A key as its `bom-ref`, unless another entry shares it: then the surface's digest tells them
 * apart, and a number when even that does not.
 */
function uniqueRef(base: string, digest: string | undefined, shared: boolean, used: Set<string>): string {
  let ref = shared && digest !== undefined ? `${base}#${digest.replace(/^sha256:/, "").slice(0, 12)}` : base;
  for (let n = 2; used.has(ref); n++) ref = `${base}#${n}`;
  used.add(ref);
  return ref;
}

function fromEntry(entry: BomEntry, ref: string): Item {
  const common = [
    ...entryProperties(entry.subject.kind, entry.key, entry.decision, entry.projects),
    ...sourceProperties(entry.subject.source),
  ];
  const subject = entry.subject;
  const advisories = entry.advisories ?? [];
  if (subject.kind === "plugin") return { ref, key: entry.key, plugin: true, component: pluginComponent(subject, entry.key, ref, common), advisories };
  const broughtBy = subject.source.plugin;
  if (subject.transport.type === "stdio") {
    return { ref, key: entry.key, plugin: false, broughtBy, component: serverComponent(subject, entry.key, ref, common), advisories };
  }
  return { ref, key: entry.key, plugin: false, broughtBy, service: serverService(subject, entry.key, ref, common), advisories };
}

function fromUnaudited(unaudited: BomUnaudited, ref: string): Item {
  const isPlugin = unaudited.key.startsWith(PLUGIN_KEY_PREFIX) && !isPluginServerKey(unaudited.key);
  const properties = [...entryProperties(isPlugin ? "plugin" : "mcp-server", unaudited.key, undefined, unaudited.projects), { name: "stanchit:unaudited", value: "true" }];
  const broughtBy = isPluginServerKey(unaudited.key) ? pluginOfServerKey(unaudited.key) : undefined;
  const { transport, plugin } = unaudited.record;
  const base = { ref, key: unaudited.key, plugin: isPlugin, broughtBy, advisories: unaudited.advisories ?? [] };
  if (transport !== undefined && transport.type !== "stdio") {
    return { ...base, service: service(ref, unaudited.key, transport.url, transport.headerKeys, [...properties, ...transportProperties(transport)]) };
  }
  if (transport !== undefined) {
    return { ...base, component: component("application", ref, unaudited.key, { properties: [...properties, ...transportProperties(transport)] }) };
  }
  if (plugin !== undefined) {
    const where = [{ name: "stanchit:marketplace", value: describeMarketplace(plugin.marketplace) }];
    return { ...base, component: component("application", ref, pluginName(unaudited.key), { properties: [...properties, ...where] }) };
  }
  return { ...base, component: component("application", ref, isPlugin ? pluginName(unaudited.key) : unaudited.key, { properties }) };
}

function entryProperties(kind: string, key: string, decision: BomDecision | undefined, projects: readonly string[] | undefined): Property[] {
  return [
    { name: "stanchit:kind", value: kind },
    { name: "stanchit:key", value: key },
    ...(decision === undefined ? [] : [{ name: "stanchit:decision", value: decision }]),
    ...[...new Set(projects ?? [])].sort(compare).map((project) => ({ name: "stanchit:project", value: project })),
  ];
}

function sourceProperties(source: LockedSource & { alsoIn?: string[] }): Property[] {
  return [
    { name: "stanchit:client", value: source.client },
    { name: "stanchit:file", value: source.file },
    ...(source.scope === undefined ? [] : [{ name: "stanchit:scope", value: source.scope }]),
    ...(source.alsoIn ?? []).map((file) => ({ name: "stanchit:file", value: file })),
    ...(source.plugin === undefined ? [] : [{ name: "stanchit:plugin", value: source.plugin }]),
  ];
}

function transportProperties(transport: LockedTransport): Property[] {
  if (transport.type !== "stdio") {
    return [{ name: "stanchit:transport", value: transport.type }, ...(transport.headerKeys ?? []).map((header) => ({ name: "stanchit:header", value: header }))];
  }
  return [
    { name: "stanchit:transport", value: "stdio" },
    // As a JSON array: an argument can hold a space, so joining them would not say where one ends.
    { name: "stanchit:command", value: JSON.stringify([transport.command, ...(transport.args ?? [])]) },
    ...(transport.envKeys ?? []).map((name) => ({ name: "stanchit:env", value: name })),
    ...(transport.cwd === undefined ? [] : [{ name: "stanchit:cwd", value: transport.cwd }]),
  ];
}

/** What a server declares and how it was read, after where it comes from and how it is reached. */
function surfaceProperties(server: LockedMcpServer): Property[] {
  const declared = server.serverInfo;
  return [
    ...(server.credential === undefined
      ? []
      : [
          { name: "stanchit:credential.server", value: server.credential.server },
          { name: "stanchit:credential.profile", value: server.credential.profile },
        ]),
    { name: "stanchit:protocol", value: server.protocol.version },
    // Self-reported over the wire, so a property and never the component's version.
    ...(declared?.name === undefined ? [] : [{ name: "stanchit:declared.name", value: declared.name }]),
    ...(declared?.version === undefined ? [] : [{ name: "stanchit:declared.version", value: declared.version }]),
    { name: "stanchit:digest", value: server.digest },
    ...(server.coverage === undefined
      ? []
      : [{ name: "stanchit:coverage", value: "incomplete" }, ...server.coverage.reasons.map((reason) => ({ name: "stanchit:coverage.reason", value: reason }))]),
    ...names(server.tools).map((name) => ({ name: "stanchit:tool", value: name })),
    ...names(server.prompts).map((name) => ({ name: "stanchit:prompt", value: name })),
    ...((server.resources?.length ?? 0) > 0 ? [{ name: "stanchit:resources", value: String(server.resources!.length) }] : []),
    ...((server.resourceTemplates?.length ?? 0) > 0 ? [{ name: "stanchit:resourceTemplates", value: String(server.resourceTemplates!.length) }] : []),
  ];
}

function names(members: ReadonlyArray<{ name: string }> | undefined): string[] {
  return [...new Set((members ?? []).map((member) => member.name))].sort(compare);
}

function serverComponent(server: LockedMcpServer, key: string, ref: string, common: Property[]): Json {
  const provenance = server.provenance;
  const launch = launchParts(server.launch);
  const properties = [
    ...common,
    ...transportProperties(server.transport),
    ...artifactProperties(provenance),
    ...launch.properties,
    ...surfaceProperties(server),
  ];
  const named = provenance?.ecosystem === "npm" ? npmGroupAndName(provenance.name) : { name: provenance?.name ?? key };
  return component("application", ref, named.name, {
    group: named.group,
    version: provenance?.version,
    hashes: provenance === undefined || provenance.ecosystem === "file" ? [] : hashesOf(provenance.integrity),
    purl: provenance === undefined ? undefined : purlOf(provenance),
    properties,
    components: launch.files,
  });
}

function serverService(server: LockedMcpServer, key: string, ref: string, common: Property[]): Json {
  const transport = server.transport as Exclude<LockedTransport, { type: "stdio" }>;
  return service(ref, key, transport.url, transport.headerKeys, [...common, ...transportProperties(transport), ...surfaceProperties(server)]);
}

function service(ref: string, name: string, url: string, headerKeys: string[] | undefined, properties: Property[]): Json {
  return {
    "bom-ref": ref,
    name,
    endpoints: [url],
    // Headers say a credential is sent. Their absence says nothing: OAuth needs none in the config.
    ...((headerKeys?.length ?? 0) > 0 ? { authenticated: true } : {}),
    "x-trust-boundary": true,
    properties,
  };
}

function artifactProperties(provenance: LockedProvenance | undefined): Property[] {
  if (provenance === undefined) return [];
  return [
    { name: "stanchit:artifact.ecosystem", value: provenance.ecosystem },
    ...(provenance.requested === undefined ? [] : [{ name: "stanchit:artifact.requested", value: provenance.requested }]),
    ...(provenance.ecosystem === "file" && provenance.integrity !== undefined ? [{ name: "stanchit:artifact.digest", value: provenance.integrity }] : []),
  ];
}

/** What else decides the code a server runs: its launch files as components, and the rest as properties. */
function launchParts(launch: LockedLaunch | undefined): { properties: Property[]; files: Json[] } {
  if (launch === undefined) return { properties: [], files: [] };
  return {
    properties: [
      ...sortedEntries(launch.env).map(([name, value]) => ({ name: "stanchit:launch.env", value: `${name}=${value}` })),
      ...(launch.envFile === undefined ? [] : [{ name: "stanchit:launch.envFile", value: launch.envFile }]),
      ...sortedEntries(launch.config).map(([path, hash]) => ({ name: "stanchit:launch.config", value: `${path} ${hash}` })),
    ],
    files: sortedEntries(launch.files).map(([path, hash]) => fileComponent(path, hash, "launch")),
  };
}

function pluginComponent(plugin: LockedPlugin, key: string, ref: string, common: Property[]): Json {
  const origin = plugin.origin;
  const properties = [
    ...common,
    { name: "stanchit:marketplace", value: describeMarketplace(plugin.marketplace.source) },
    ...(plugin.marketplace.commit === undefined ? [] : [{ name: "stanchit:marketplace.commit", value: plugin.marketplace.commit }]),
    { name: "stanchit:origin", value: origin.type },
    ...(origin.requested === undefined ? [] : [{ name: "stanchit:origin.requested", value: origin.requested }]),
    ...(origin.commit === undefined ? [] : [{ name: "stanchit:origin.commit", value: origin.commit }]),
    { name: "stanchit:digest", value: plugin.digest },
  ];
  const repository = origin.type === "github" && origin.repo !== undefined ? `https://github.com/${origin.repo}` : origin.url;
  const reference =
    repository === undefined || !/^https?:\/\//.test(repository) ? [] : [{ type: origin.type === "archive" ? "distribution" : "vcs", url: repository }];
  return component("application", ref, pluginName(key), {
    version: plugin.version ?? origin.version,
    hashes: origin.type === "npm" ? hashesOf(origin.integrity) : origin.type === "archive" ? hashesOf(origin.sha256) : [],
    purl: pluginPurl(plugin),
    externalReferences: reference,
    properties,
    components: sortedEntries(plugin.files).map(([path, hash]) => fileComponent(path, hash, pluginFileRole(path))),
  });
}

function fileComponent(path: string, hash: string, role: string): Json {
  return component("file", undefined, path, {
    properties: [
      { name: "stanchit:role", value: role },
      { name: "stanchit:digest", value: hash },
    ],
  });
}

function component(
  type: string,
  ref: string | undefined,
  name: string,
  fields: { group?: string; version?: string; hashes?: Hash[]; purl?: string; externalReferences?: Json[]; properties?: Property[]; components?: Json[] },
): Json {
  return {
    type,
    ...(ref === undefined ? {} : { "bom-ref": ref }),
    ...(fields.group === undefined ? {} : { group: fields.group }),
    name,
    ...(fields.version === undefined ? {} : { version: fields.version }),
    ...((fields.hashes?.length ?? 0) > 0 ? { hashes: fields.hashes } : {}),
    ...(fields.purl === undefined ? {} : { purl: fields.purl }),
    ...((fields.externalReferences?.length ?? 0) > 0 ? { externalReferences: fields.externalReferences } : {}),
    ...((fields.properties?.length ?? 0) > 0 ? { properties: fields.properties } : {}),
    ...((fields.components?.length ?? 0) > 0 ? { components: fields.components } : {}),
  };
}

function sortedEntries(record: Readonly<Record<string, string>> | undefined): Array<[string, string]> {
  return Object.entries(record ?? {}).sort(([a], [b]) => compare(a, b));
}

/** The plugin's own name, from its key: `plugin:<name>@<marketplace>`. */
function pluginName(key: string): string {
  const id = pluginId(key);
  const at = id.indexOf("@");
  return at > 0 ? id.slice(0, at) : id;
}

/**
 * The hashes an integrity string states: an SRI list (`sha512-<base64>`, npm's `dist.integrity`),
 * `sha256:<hex>`, or bare hex. One that does not decode to the length its algorithm makes is left
 * out rather than written wrong.
 */
export function hashesOf(integrity: string | undefined): Hash[] {
  if (integrity === undefined) return [];
  const found = new Map<string, Hash>();
  for (const token of integrity.trim().split(/\s+/)) {
    const sri = /^sha(1|256|384|512)-([A-Za-z0-9+/]+={0,2})(?:\?.*)?$/.exec(token);
    const prefixed = /^sha(1|256|384|512):([A-Fa-f0-9]+)$/.exec(token);
    const bare = /^[A-Fa-f0-9]{64}$/.test(token) ? token : undefined;
    const bits = sri?.[1] ?? prefixed?.[1] ?? (bare === undefined ? undefined : "256");
    const content = sri !== null ? Buffer.from(sri[2]!, "base64").toString("hex") : (prefixed?.[2] ?? bare)?.toLowerCase();
    if (bits === undefined || content === undefined || content.length !== HEX_LENGTH[bits]) continue;
    const alg = `SHA-${bits}`;
    if (!found.has(alg)) found.set(alg, { alg, content });
  }
  return [...found.values()];
}

/** The package URL for what a server runs, when it is a released package: npm, PyPI, or an image by digest. */
export function purlOf(provenance: LockedProvenance): string | undefined {
  switch (provenance.ecosystem) {
    case "npm":
      return provenance.version === undefined ? undefined : npmPurl(provenance.name, provenance.version);
    case "pypi":
      // The purl spec for PyPI: the name in lower case, with `_` as `-`.
      return provenance.version === undefined
        ? undefined
        : `pkg:pypi/${encodeURIComponent(provenance.name.toLowerCase().replace(/_/g, "-"))}@${encodeURIComponent(provenance.version)}`;
    case "oci": {
      if (provenance.integrity === undefined || !/^sha256:[a-f0-9]{64}$/.test(provenance.integrity)) return undefined;
      // A digest or a tag is not part of the repository; a port in the first segment is. Sliced
      // rather than matched: the name is the lock's, and a pattern over it can be made to backtrack.
      const at = provenance.name.indexOf("@");
      const untagged = at === -1 ? provenance.name : provenance.name.slice(0, at);
      const slash = untagged.lastIndexOf("/");
      const colon = untagged.indexOf(":", slash + 1);
      const repository = colon === -1 ? untagged : untagged.slice(0, colon);
      const name = repository.slice(repository.lastIndexOf("/") + 1).toLowerCase();
      if (name === "") return undefined;
      return `pkg:oci/${encodeURIComponent(name)}@${encodeURIComponent(provenance.integrity)}?repository_url=${encodeURIComponent(repository).replace(/%2F/g, "/")}`;
    }
    case "file":
      return undefined;
  }
}

/**
 * An npm package's scope and bare name, split as CycloneDX splits them and as its own npm tooling
 * writes them: `@acme/server` is group `@acme` and name `server`. A scanner shows group and name
 * apart and matches by purl, so a scope left in the name read as part of the package's name. A name
 * with no scope, or a scope with nothing after it, is left whole.
 */
export function npmGroupAndName(name: string): { group?: string; name: string } {
  if (!name.startsWith("@")) return { name };
  const slash = name.indexOf("/");
  if (slash <= 1 || slash === name.length - 1) return { name };
  return { group: name.slice(0, slash), name: name.slice(slash + 1) };
}

function npmPurl(name: string, version: string): string | undefined {
  const slash = name.startsWith("@") ? name.indexOf("/") : -1;
  if (name.startsWith("@") && slash === -1) return undefined;
  const namespace = slash === -1 ? "" : `${encodeURIComponent(name.slice(0, slash))}/`;
  const bare = slash === -1 ? name : name.slice(slash + 1);
  return `pkg:npm/${namespace}${encodeURIComponent(bare)}@${encodeURIComponent(version)}`;
}

/** An npm plugin by its package and version, a GitHub one by its repository and commit. */
function pluginPurl(plugin: LockedPlugin): string | undefined {
  const origin = plugin.origin;
  if (origin.type === "npm" && origin.package !== undefined && origin.version !== undefined) return npmPurl(origin.package, origin.version);
  if (origin.type === "github" && origin.repo !== undefined && origin.commit !== undefined) {
    const [owner, repo, ...rest] = origin.repo.split("/");
    if (owner === undefined || repo === undefined || owner === "" || repo === "" || rest.length > 0) return undefined;
    return `pkg:github/${encodeURIComponent(owner.toLowerCase())}/${encodeURIComponent(repo.toLowerCase())}@${encodeURIComponent(origin.commit)}`;
  }
  return undefined;
}

/**
 * Every component and service, with what it depends on: a plugin on the servers it brings, the
 * root on everything nothing else brings. CycloneDX asks for an empty entry for one that depends
 * on nothing, so the graph is complete rather than silent.
 */
function dependencyGraph(items: Item[], rootRef: string | undefined): Json[] {
  const pluginRefs = new Map<string, string[]>();
  for (const item of items) if (item.plugin) pluginRefs.set(item.key, [...(pluginRefs.get(item.key) ?? []), item.ref]);
  const brought = new Map<string, string[]>();
  for (const item of items) {
    for (const plugin of item.broughtBy === undefined ? [] : (pluginRefs.get(item.broughtBy) ?? [])) brought.set(plugin, [...(brought.get(plugin) ?? []), item.ref]);
  }
  const graph = [...items]
    .sort((a, b) => compare(a.ref, b.ref))
    .map((item) => ({ ref: item.ref, dependsOn: (brought.get(item.ref) ?? []).sort(compare) }));
  if (rootRef === undefined) return graph;
  const top = items.filter((item) => item.broughtBy === undefined || !pluginRefs.has(item.broughtBy)).map((item) => item.ref);
  return [{ ref: rootRef, dependsOn: top.sort(compare) }, ...graph];
}

/** One vulnerability per advisory, affecting every entry it was given for; the same id with other details is listed apart. */
function vulnerabilitiesOf(items: Item[], used: Set<string>): Json[] {
  const groups = new Map<string, { advisory: Advisory; refs: string[] }>();
  for (const item of items) {
    for (const advisory of item.advisories) {
      const aliases = [...new Set(advisory.aliases)].sort(compare);
      const key = JSON.stringify([advisory.id, advisory.severity, advisory.summary ?? null, advisory.fixed ?? null, advisory.url, aliases]);
      const group = groups.get(key) ?? { advisory: { ...advisory, aliases }, refs: [] };
      if (!group.refs.includes(item.ref)) group.refs.push(item.ref);
      groups.set(key, group);
    }
  }
  return [...groups.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([, { advisory, refs }]) => {
      const source = { name: "OSV", url: advisory.url };
      return {
        "bom-ref": uniqueRef(`vulnerability:${advisory.id}`, undefined, false, used),
        id: advisory.id,
        source,
        ...(advisory.aliases.length > 0 ? { references: advisory.aliases.map((alias) => ({ id: alias, source: { name: "OSV", url: advisoryUrl(alias) } })) } : {}),
        ratings: [{ source, severity: SEVERITY[advisory.severity] }],
        ...(advisory.summary === undefined ? {} : { description: advisory.summary }),
        ...(advisory.fixed === undefined ? {} : { recommendation: `Upgrade to ${advisory.fixed} or later.` }),
        affects: refs.sort(compare).map((ref) => ({ ref })),
      };
    });
}

/** A name-based UUID (RFC 9562 version 5) in this BOM namespace. */
function uuidV5(name: string): string {
  const namespace = Buffer.from(SERIAL_NAMESPACE.replace(/-/g, ""), "hex");
  const hash = createHash("sha1").update(namespace).update(name, "utf8").digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
