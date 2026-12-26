/**
 * `stanchit bom` and the CycloneDX it writes. The output is checked against the CycloneDX 1.6
 * schema itself (test/fixtures/cyclonedx, copied from CycloneDX/specification at 1.6.1, Apache
 * License 2.0), because a BOM that only this tool's own tests accept is one nobody else can read.
 */
import { lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bomInputFromLock, cyclonedx, pluginDigest, type Advisory, type BomInput } from "@stanchit/core";
import { runBom } from "../src/commands/bom";
import { buildLockedServer } from "../src/lock/build";
import { writeLockfile } from "../src/lock/io";
import type { LockedPlugin, Lockfile } from "../src/lock/types";
import { LOCKFILE_VERSION_WITH_PLUGIN_SERVERS, pluginKey, pluginServerKey } from "../src/lock/types";
import { configured, http, makeTool, PROMPT, RESOURCE, stdio, surface } from "./helpers";

const FIXTURES = new URL("./fixtures/cyclonedx/", import.meta.url);

async function validator(): Promise<(document: unknown) => string[]> {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  // The two formats CycloneDX uses that ajv-formats does not define, read as loosely as the spec allows.
  ajv.addFormat("iri-reference", /^\S*$/u);
  ajv.addFormat("idn-email", /^[^\s@]+@[^\s@]+$/u);
  for (const name of ["spdx.schema.json", "jsf-0.82.schema.json"]) {
    ajv.addSchema(JSON.parse(await readFile(fileURLToPath(new URL(name, FIXTURES)), "utf8")) as object);
  }
  const compiled = ajv.compile(JSON.parse(await readFile(fileURLToPath(new URL("bom-1.6.schema.json", FIXTURES)), "utf8")) as object);
  return (document) => (compiled(document) ? [] : (compiled.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`));
}

/** A key shaped like a credential: built here, so no literal in this file reads as one. */
const SECRET = ["Zq", "8".repeat(9), "Wv", "3".repeat(9)].join("");

const PLUGIN = pluginKey("linear-tools", "acme-marketplace");
const PLUGIN_SERVER = pluginServerKey(PLUGIN, "linear");

function sampleLock(): Lockfile {
  const npm = buildLockedServer(
    configured("github", stdio("npx", ["-y", "@acme/github-mcp@1.2.3"])),
    surface({ tools: [makeTool({ name: "search_issues" }), makeTool({ name: "create_issue" })], prompts: [PROMPT], resources: [RESOURCE] }),
  );
  npm.provenance = { ecosystem: "npm", name: "@acme/github-mcp", version: "1.2.3", integrity: `sha512-${Buffer.alloc(64, 7).toString("base64")}`, requested: "1.2.3" };
  npm.launch = { env: { NODE_OPTIONS: "--import=./tracing.mjs" }, files: { "tracing.mjs": `sha256:${"a".repeat(64)}` }, config: { ".npmrc": `sha256:${"b".repeat(64)}` } };

  const pypi = buildLockedServer(configured("fetch", stdio("uvx", ["mcp_server_fetch==2.0.1"])), surface({ tools: [makeTool({ name: "fetch" })] }));
  pypi.provenance = { ecosystem: "pypi", name: "mcp_server_fetch", version: "2.0.1", integrity: `sha256:${"c".repeat(64)}` };

  const oci = buildLockedServer(configured("browser", stdio("docker", ["run", "-i", "ghcr.io/acme/browser:latest"])), surface());
  oci.provenance = { ecosystem: "oci", name: "ghcr.io/acme/browser:latest", integrity: `sha256:${"d".repeat(64)}`, requested: "latest" };

  const file = buildLockedServer(configured("local", stdio("node", ["./server.js"])), surface());
  file.provenance = { ecosystem: "file", name: "server.js", integrity: `sha256:${"e".repeat(64)}` };

  const remote = buildLockedServer(
    configured("docs", { type: "http", url: `https://mcp.example.com/v1/${SECRET}/mcp`, headers: { Authorization: `Bearer ${SECRET}` } }),
    surface({ tools: [makeTool({ name: "search_docs" })] }),
  );

  const files = {
    ".claude-plugin/plugin.json": `sha256:${"1".repeat(64)}`,
    "skills/triage/SKILL.md": `sha256:${"2".repeat(64)}`,
    "hooks/hooks.json": `sha256:${"3".repeat(64)}`,
    "README.md": `sha256:${"4".repeat(64)}`,
  };
  const plugin: LockedPlugin = {
    kind: "plugin",
    source: { client: "claude-code", file: ".claude/settings.json", scope: "project" },
    marketplace: { source: { source: "github", repo: "acme/marketplace" }, commit: "f".repeat(40) },
    origin: { type: "github", repo: "acme/Linear-Tools", commit: "9".repeat(40) },
    version: "0.4.0",
    files,
    digest: pluginDigest(files),
  };
  const pluginServer = buildLockedServer(
    { name: PLUGIN_SERVER, source: { client: "claude-code", file: `${PLUGIN} › .mcp.json`, plugin: PLUGIN }, transport: http("https://mcp.linear.example/sse") },
    surface({ tools: [makeTool({ name: "list_issues" })] }),
  );

  return {
    lockfileVersion: LOCKFILE_VERSION_WITH_PLUGIN_SERVERS,
    subjects: { github: npm, fetch: pypi, browser: oci, local: file, docs: remote, [PLUGIN]: plugin, [PLUGIN_SERVER]: pluginServer },
    unaudited: {
      laptop: { transport: { type: "stdio", command: "node", args: ["/opt/tool.js"] } },
      intranet: { transport: { type: "http", url: "https://mcp.intranet.example/mcp", headerKeys: ["X-Api-Key"] } },
      [pluginKey("private-plugin", "corp")]: { plugin: { marketplace: { source: "git", url: "https://git.example.com/corp/plugins.git" } } },
    },
  };
}

interface Bom {
  serialNumber: string;
  metadata: { component?: { "bom-ref": string; name: string }; tools: { components: Array<{ name: string; version: string }> } };
  components?: Array<Record<string, unknown> & { "bom-ref": string; name: string; properties?: Array<{ name: string; value: string }> }>;
  services?: Array<Record<string, unknown> & { "bom-ref": string; name: string; properties?: Array<{ name: string; value: string }> }>;
  dependencies?: Array<{ ref: string; dependsOn: string[] }>;
  vulnerabilities?: Array<Record<string, unknown> & { id: string; affects: Array<{ ref: string }> }>;
}

function write(input: BomInput, subject?: string): Bom {
  return JSON.parse(cyclonedx(input, { tool: { name: "stanchit", version: "test" }, ...(subject === undefined ? {} : { subject: { name: subject } }) })) as Bom;
}

function byRef(bom: Bom, ref: string): Record<string, unknown> & { properties?: Array<{ name: string; value: string }> } {
  const found = [...(bom.components ?? []), ...(bom.services ?? [])].find((item) => item["bom-ref"] === ref);
  if (found === undefined) throw new Error(`no component or service ${ref}`);
  return found;
}

function property(item: { properties?: Array<{ name: string; value: string }> }, name: string): string[] {
  return (item.properties ?? []).filter((entry) => entry.name === name).map((entry) => entry.value);
}

describe("the CycloneDX a lock gives", () => {
  it("is valid CycloneDX 1.6, advisories included", async () => {
    const validate = await validator();
    // The schema is really applied: a component of a type CycloneDX does not have is refused.
    expect(validate({ bomFormat: "CycloneDX", specVersion: "1.6", components: [{ type: "mcp-server", name: "x" }] })).not.toEqual([]);
    const input = bomInputFromLock(sampleLock());
    const advisory: Advisory = {
      id: "GHSA-aaaa-bbbb-cccc",
      aliases: ["CVE-2026-0001"],
      severity: "high",
      summary: "Path traversal in search",
      fixed: "1.2.4",
      url: "https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc",
    };
    const unrated: Advisory = { id: "PYSEC-2026-1", aliases: [], severity: "unrated", url: "https://osv.dev/vulnerability/PYSEC-2026-1" };
    const withAdvisories: BomInput = {
      ...input,
      entries: input.entries.map((entry) =>
        entry.key === "github" ? { ...entry, advisories: [advisory] } : entry.key === "fetch" ? { ...entry, advisories: [unrated] } : entry,
      ),
    };
    for (const document of [write(input), write(input, "acme/web"), write(withAdvisories, "acme/web")]) {
      expect(validate(document)).toEqual([]);
    }
    const bom = write(withAdvisories);
    expect(bom.vulnerabilities?.map((entry) => [entry.id, entry.affects.map((affect) => affect.ref)])).toEqual([
      ["GHSA-aaaa-bbbb-cccc", ["github"]],
      ["PYSEC-2026-1", ["fetch"]],
    ]);
    expect(bom.vulnerabilities?.[0]).toMatchObject({ ratings: [{ severity: "high" }], recommendation: "Upgrade to 1.2.4 or later.", references: [{ id: "CVE-2026-0001" }] });
    expect(bom.vulnerabilities?.[1]).toMatchObject({ ratings: [{ severity: "unknown" }] });
  });

  it("names each server for the package it runs, with its package URL and the registry's hash", () => {
    const bom = write(bomInputFromLock(sampleLock()));
    expect(byRef(bom, "github")).toMatchObject({
      type: "application",
      // The scope is the group, as CycloneDX splits it; Dependency-Track showed "@acme/github-mcp" as the name.
      group: "@acme",
      name: "github-mcp",
      version: "1.2.3",
      purl: "pkg:npm/%40acme/github-mcp@1.2.3",
      hashes: [{ alg: "SHA-512", content: "07".repeat(64) }],
    });
    expect(property(byRef(bom, "github"), "stanchit:tool")).toEqual(["create_issue", "search_issues"]);
    expect(property(byRef(bom, "github"), "stanchit:prompt")).toEqual(["summarize"]);
    expect(property(byRef(bom, "github"), "stanchit:resources")).toEqual(["1"]);
    expect(property(byRef(bom, "github"), "stanchit:launch.env")).toEqual(["NODE_OPTIONS=--import=./tracing.mjs"]);
    expect(byRef(bom, "github").components).toEqual([
      { type: "file", name: "tracing.mjs", properties: [{ name: "stanchit:role", value: "launch" }, { name: "stanchit:digest", value: `sha256:${"a".repeat(64)}` }] },
    ]);
    expect(byRef(bom, "fetch")).toMatchObject({ purl: "pkg:pypi/mcp-server-fetch@2.0.1", hashes: [{ alg: "SHA-256", content: "c".repeat(64) }] });
    expect(byRef(bom, "browser")).toMatchObject({
      purl: `pkg:oci/browser@sha256%3A${"d".repeat(64)}?repository_url=ghcr.io/acme/browser`,
      hashes: [{ alg: "SHA-256", content: "d".repeat(64) }],
    });
  });

  it("keeps a file pin out of hashes, since it is not the hash of the file's bytes", () => {
    const local = byRef(write(bomInputFromLock(sampleLock())), "local");
    expect(local).not.toHaveProperty("hashes");
    expect(local).not.toHaveProperty("purl");
    expect(property(local, "stanchit:artifact.digest")).toEqual([`sha256:${"e".repeat(64)}`]);
  });

  it("lists a remote server as a service outside the trust boundary, with what the lock redacted still redacted", () => {
    const lock = sampleLock();
    const text = cyclonedx(bomInputFromLock(lock), { tool: { name: "stanchit", version: "test" } });
    expect(text).not.toContain(SECRET);
    const docs = byRef(JSON.parse(text) as Bom, "docs");
    expect(docs).toMatchObject({ name: "docs", endpoints: ["https://mcp.example.com/v1/REDACTED/mcp"], authenticated: true, "x-trust-boundary": true });
    expect(property(docs, "stanchit:header")).toEqual(["Authorization"]);
  });

  it("holds a plugin's files, and has it depend on the servers it brings", () => {
    const bom = write(bomInputFromLock(sampleLock()), "acme/web");
    const plugin = byRef(bom, PLUGIN);
    expect(plugin).toMatchObject({
      name: "linear-tools",
      version: "0.4.0",
      purl: `pkg:github/acme/linear-tools@${"9".repeat(40)}`,
      externalReferences: [{ type: "vcs", url: "https://github.com/acme/Linear-Tools" }],
    });
    expect((plugin.components as Array<{ name: string; properties: Array<{ name: string; value: string }> }>).map((file) => [file.name, file.properties[0]!.value])).toEqual([
      [".claude-plugin/plugin.json", "code"],
      ["README.md", "other"],
      ["hooks/hooks.json", "code"],
      ["skills/triage/SKILL.md", "context"],
    ]);
    const graph = new Map((bom.dependencies ?? []).map((entry) => [entry.ref, entry.dependsOn]));
    expect(graph.get(PLUGIN)).toEqual([PLUGIN_SERVER]);
    expect(graph.get("root")).not.toContain(PLUGIN_SERVER);
    expect(graph.get("root")).toContain(PLUGIN);
    expect(graph.get("github")).toEqual([]);
    // Every component and service is in the graph, as CycloneDX asks.
    const refs = [...(bom.components ?? []), ...(bom.services ?? [])].map((item) => item["bom-ref"]).sort();
    expect([...graph.keys()].filter((ref) => ref !== "root").sort()).toEqual(refs);
  });

  it("lists what the lock agreed to leave unaudited, marked so", () => {
    const bom = write(bomInputFromLock(sampleLock()));
    expect(property(byRef(bom, "unaudited:laptop"), "stanchit:unaudited")).toEqual(["true"]);
    expect(byRef(bom, "unaudited:intranet")).toMatchObject({ endpoints: ["https://mcp.intranet.example/mcp"], authenticated: true });
    expect(byRef(bom, `unaudited:${pluginKey("private-plugin", "corp")}`)).toMatchObject({ name: "private-plugin" });
  });

  it("gives an unaudited entry's advisories as vulnerabilities that affect it, as a pinned entry's are", async () => {
    // The control plane looks advisories up for what it cannot audit too; a BOM without them understated what runs.
    const advisory: Advisory = { id: "GHSA-1111-2222-3333", aliases: [], severity: "high", summary: "Arbitrary file read", url: "https://osv.dev/vulnerability/GHSA-1111-2222-3333" };
    const input = bomInputFromLock(sampleLock());
    const bom = write({
      entries: input.entries.map((entry) => (entry.key === "github" ? { ...entry, advisories: [advisory] } : entry)),
      unaudited: (input.unaudited ?? []).map((entry) => (entry.key === "laptop" ? { ...entry, advisories: [advisory] } : entry)),
    });
    expect(bom.vulnerabilities?.map((entry) => [entry.id, entry.affects.map((affect) => affect.ref)])).toEqual([["GHSA-1111-2222-3333", ["github", "unaudited:laptop"]]]);
    expect((await validator())(bom)).toEqual([]);
  });

  it("states a retired server as retired, not as denied", async () => {
    const lock = sampleLock();
    const bom = write({ entries: [{ key: "github", subject: lock.subjects["github"]!, decision: "retired", projects: ["web"] }] });
    expect(property(byRef(bom, "github"), "stanchit:decision")).toEqual(["retired"]);
    expect((await validator())(bom)).toEqual([]);
  });

  it("writes the same bytes for the same lock, with a serial number taken from them", () => {
    const options = { tool: { name: "stanchit", version: "test" } };
    const first = cyclonedx(bomInputFromLock(sampleLock()), options);
    expect(cyclonedx(bomInputFromLock(sampleLock()), options)).toBe(first);
    expect((JSON.parse(first) as Bom).serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const lock = sampleLock();
    delete lock.subjects["fetch"];
    expect((JSON.parse(cyclonedx(bomInputFromLock(lock), options)) as Bom).serialNumber).not.toBe((JSON.parse(first) as Bom).serialNumber);
  });

  it("tells apart two surfaces under one key, as the control plane can hold", () => {
    const lock = sampleLock();
    const other = buildLockedServer(configured("github", stdio("npx", ["-y", "@acme/github-mcp@1.2.3"])), surface({ tools: [makeTool({ name: "delete_repo" })] }));
    const bom = write({ entries: [{ key: "github", subject: lock.subjects["github"]!, decision: "approved", projects: ["web", "api"] }, { key: "github", subject: other, decision: "pending", projects: ["ops"] }] });
    const refs = (bom.components ?? []).map((item) => item["bom-ref"]);
    expect(new Set(refs).size).toBe(2);
    for (const ref of refs) expect(ref).toMatch(/^github#[0-9a-f]{12}$/);
    expect((bom.components ?? []).map((item) => [property(item, "stanchit:decision")[0], property(item, "stanchit:project")]).sort()).toEqual([
      ["approved", ["api", "web"]],
      ["pending", ["ops"]],
    ]);
  });
});

describe("stanchit bom", () => {
  let root: string;
  let out: string[];
  let err: string[];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "stanchit-bom-")));
    await writeLockfile(join(root, "mcp.lock"), sampleLock());
    out = [];
    err = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("writes the BOM to standard output, as core writes it from the lock", async () => {
    const code = await runBom({ projectRoot: root, lockPath: join(root, "mcp.lock") });
    expect(code).toBe(0);
    const bom = JSON.parse(out.join("")) as Bom;
    expect(bom.metadata.tools.components[0]?.name).toBe("stanchit");
    expect(bom.metadata.component).toBeUndefined();
    expect((bom.components ?? []).length + (bom.services ?? []).length).toBe(10);
  });

  it("names the project when asked, and writes to --out", async () => {
    const code = await runBom({ projectRoot: root, lockPath: join(root, "mcp.lock"), out: "sbom/mcp.cdx.json", project: "acme/web" });
    expect(code).toBe(0);
    const bom = JSON.parse(await readFile(join(root, "sbom/mcp.cdx.json"), "utf8")) as Bom;
    expect(bom.metadata.component?.name).toBe("acme/web");
    expect(out.join("")).toContain("sbom/mcp.cdx.json");
  });

  it("refuses to write through a symbolic link the checkout holds", async () => {
    const elsewhere = join(root, "elsewhere.txt");
    await writeFile(elsewhere, "untouched\n");
    await symlink(elsewhere, join(root, "mcp.cdx.json"));
    const code = await runBom({ projectRoot: root, lockPath: join(root, "mcp.lock"), out: "mcp.cdx.json" });
    expect(code).toBe(2);
    expect(err.join("")).toContain("symbolic link");
    expect(await readFile(elsewhere, "utf8")).toBe("untouched\n");
    expect((await lstat(join(root, "mcp.cdx.json"))).isSymbolicLink()).toBe(true);
  });

  it("takes no arguments", async () => {
    expect(await runBom({ projectRoot: root, lockPath: join(root, "mcp.lock"), extra: ["spdx"] })).toBe(2);
    expect(out.join("")).toBe("");
  });

  it("needs a lock", async () => {
    await expect(runBom({ projectRoot: root, lockPath: join(root, "missing.lock") })).rejects.toThrow(/no lockfile/);
  });
});
