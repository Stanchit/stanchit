/**
 * `stanchit policy export` and `policy check`, run as a user would: a lock on disk, files out.
 *
 * The formats themselves are tested in core (`core/test/policy.test.ts`). These tests cover what
 * the command adds: where files go, what it says about servers it could not name or that float,
 * `--strict`, `--json`, and comparing a deployed file.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reseal } from "@stanchit/core";
import { runPolicy, type PolicyOptions } from "../src/commands/policy";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import { buildLockedServer } from "../src/lock/build";
import { writeLockfile } from "../src/lock/io";
import type { LockedMarketplaceSource, LockedPlugin, LockedSubject } from "../src/lock/types";
import { configured, http, lockWith, stdio, surface } from "./helpers";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stanchit-policy-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function captured<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string) => ((stdout += chunk), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write;
  try {
    return { result: await run(), stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

const options = (fields: Partial<PolicyOptions>): PolicyOptions => ({
  action: "export",
  projectRoot: root,
  lockPath: join(root, "mcp.lock"),
  strict: false,
  json: false,
  ...fields,
});

async function writeLock(servers: Record<string, ReturnType<typeof stdio>>): Promise<void> {
  const entries = Object.fromEntries(Object.entries(servers).map(([name, transport]) => [name, { config: configured(name, transport), surface: surface() }]));
  await writeLockfile(join(root, "mcp.lock"), lockWith(entries));
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

describe("policy export", () => {
  it("writes one file per client and a README, into ./stanchit-policy by default", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]), remote: http("https://mcp.example.com/mcp") });
    const run = await captured(() => runPolicy(options({})));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(await filesUnder(join(root, "stanchit-policy"))).toEqual([
      "README.md",
      "claude-code/managed-settings.d/50-stanchit.json",
      "codex/requirements.toml",
      "copilot/managed-settings.json",
      "cursor/dashboard-allowlist.txt",
      "cursor/permissions.json",
    ]);
    const readme = await readFile(join(root, "stanchit-policy", "README.md"), "utf8");
    expect(readme).toContain("cannot see a tool's definition");
    expect(run.stdout).toContain("Policy for 2 approved server(s)");
  });

  it("writes only the client asked for, where it was told to", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    expect((await captured(() => runPolicy(options({ client: "codex", out: "policies" })))).result).toBe(EXIT_CLEAN);
    expect(await filesUnder(join(root, "policies"))).toEqual(["README.md", "codex/requirements.toml"]);
  });

  it("names a server whose version floats, and fails on it under --strict", async () => {
    await writeLock({ floating: stdio("npx", ["-y", "some-server"]) });
    const loose = await captured(() => runPolicy(options({})));
    expect(loose.result).toBe(EXIT_CLEAN);
    expect(loose.stdout).toMatch(/floating: asks for some-server, so any release published under that name will start/);
    expect((await captured(() => runPolicy(options({ strict: true })))).result).toBe(EXIT_DRIFT);
  });

  it("says why a server was left out, and fails on it under --strict", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]), keyed: stdio("srv", ["--token", "${API_TOKEN}"]) });
    const run = await captured(() => runPolicy(options({})));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toMatch(/Left out of every policy[\s\S]*keyed: its command or address uses a variable/);
    expect((await captured(() => runPolicy(options({ strict: true })))).result).toBe(EXIT_DRIFT);
  });

  it("does not fail --strict for a remote server Cursor can allow from its dashboard list", async () => {
    await writeLock({ remote: http("https://mcp.example.com/mcp") });
    const run = await captured(() => runPolicy(options({ strict: true })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toMatch(/Allowed in only one of a client's files[\s\S]*remote/);
  });

  it("reports in JSON for CI", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    const run = await captured(() => runPolicy(options({ json: true })));
    const report = JSON.parse(run.stdout) as { digest: string; approved: string[]; files: string[] };
    expect(report.approved).toEqual(["pinned"]);
    expect(report.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(report.files).toHaveLength(6);
  });

  it("refuses an unknown client and an output path that is a file", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    expect((await captured(() => runPolicy(options({ client: "zed" })))).result).toBe(EXIT_INCOMPLETE);
    await writeFile(join(root, "taken"), "x");
    expect((await captured(() => runPolicy(options({ out: "taken" })))).result).toBe(EXIT_INCOMPLETE);
  });
});

describe("policy check", () => {
  const deployedPath = () => join(root, "deployed.json");

  async function exportClaude(): Promise<string> {
    await captured(() => runPolicy(options({ client: "claude-code" })));
    return readFile(join(root, "stanchit-policy", "claude-code", "managed-settings.d", "50-stanchit.json"), "utf8");
  }

  it("passes when the deployed file is what export wrote", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    await writeFile(deployedPath(), await exportClaude());
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json" })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toContain("matches what mcp.lock approves");
  });

  it("fails when the deployed file allows a server the lock does not approve", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    const policy = JSON.parse(await exportClaude()) as { allowedMcpServers: unknown[] };
    policy.allowedMcpServers.push({ serverCommand: ["npx", "-y", "unreviewed"] });
    await writeFile(deployedPath(), JSON.stringify(policy));
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json" })));
    expect(run.result).toBe(EXIT_DRIFT);
    expect(run.stdout).toMatch(/Allowed, but not approved:\s+command: npx -y unreviewed/);
  });

  it("fails when the lock approves a server the deployed file does not allow", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    await writeFile(deployedPath(), await exportClaude());
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]), added: stdio("npx", ["-y", "added-server@2.0.0"]) });
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", json: true })));
    expect(run.result).toBe(EXIT_DRIFT);
    expect((JSON.parse(run.stdout) as { missesApproved: string[] }).missesApproved).toEqual(["command: npx -y added-server@2.0.0"]);
  });

  it("needs a client and a deployed file", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    expect((await captured(() => runPolicy(options({ action: "check", deployed: "x" })))).result).toBe(EXIT_INCOMPLETE);
    expect((await captured(() => runPolicy(options({ action: "check", client: "copilot" })))).result).toBe(EXIT_INCOMPLETE);
    expect((await captured(() => runPolicy(options({ action: "check", client: "codex" })))).result).toBe(EXIT_INCOMPLETE);
  });

  it("refuses an unknown action", async () => {
    expect((await captured(() => runPolicy(options({ action: "apply" })))).result).toBe(EXIT_INCOMPLETE);
  });
});

/*
 * Codex's requirements.toml, read as TOML. `policy check` used to refuse it and say to compare the
 * export by hand. The fixture is laid out the way an administrator keeps it, not as export writes
 * it, so what is compared is what Codex reads: each server's name with its identity.
 */
describe("policy check for Codex", () => {
  const FIXTURE = fileURLToPath(new URL("./fixtures/clients/codex-requirements.toml", import.meta.url));
  const approved = { docs: http("https://mcp.example.com/docs"), memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2026.8.31"]) };
  const check = (json = false) => captured(() => runPolicy(options({ action: "check", client: "codex", deployed: "requirements.toml", json })));
  const deploy = async (text: string) => writeFile(join(root, "requirements.toml"), text, "utf8");

  it("passes when the deployed file allows what the lock approves, however it is laid out", async () => {
    await writeLock(approved);
    await deploy(await readFile(FIXTURE, "utf8"));
    const run = await check();
    expect(run.stdout).toContain("the deployed codex policy matches what mcp.lock approves");
    expect(run.result).toBe(EXIT_CLEAN);
    // And what export writes, byte for byte, matches too.
    await captured(() => runPolicy(options({ client: "codex" })));
    await deploy(await readFile(join(root, "stanchit-policy", "codex", "requirements.toml"), "utf8"));
    expect((await check()).result).toBe(EXIT_CLEAN);
  });

  it("fails on a server the lock does not approve, a rule broader than exact, and an approved server it leaves out", async () => {
    await writeLock({ ...approved, added: stdio("npx", ["-y", "added-server@2.0.0"]) });
    await deploy(
      `${await readFile(FIXTURE, "utf8")}\n[mcp_servers.helper.identity]\ncommand = { executable = "npx", args = [{ match = "prefix", value = "helper" }] }\n\n[mcp_servers.shell]\nidentity = { command = "sh" }\n`,
    );
    const run = await check(true);
    expect(run.result).toBe(EXIT_DRIFT);
    const drift = JSON.parse(run.stdout) as { client: string; matches: boolean; allowsUnapproved: string[]; missesApproved: string[]; problems: string[] };
    expect(drift).toMatchObject({ client: "codex", matches: false, problems: [] });
    expect(drift.allowsUnapproved).toEqual(["helper: command npx <prefix helper>", "shell: command sh, with any arguments"]);
    expect(drift.missesApproved).toEqual(["added: command npx -y added-server@2.0.0"]);
  });

  it("reports a file merged in before plugin servers were filtered with no Codex plugin approved", async () => {
    await writeLock(approved);
    await deploy((await readFile(FIXTURE, "utf8")).replace(/\n# Codex checks a plugin's servers[\s\S]*$/, "\n"));
    const run = await check();
    expect(run.result).toBe(EXIT_DRIFT);
    expect(run.stdout).toMatch(/Weakens the policy:\s+no plugin lists `mcp_servers`, so Codex allows every server every plugin brings/);
  });

  it("compares the name as well as what runs, as Codex does", async () => {
    await writeLock(approved);
    await deploy((await readFile(FIXTURE, "utf8")).replace("[mcp_servers.docs]", "[mcp_servers.documentation]"));
    const run = await check(true);
    expect(run.result).toBe(EXIT_DRIFT);
    expect(JSON.parse(run.stdout)).toMatchObject({ allowsUnapproved: ["documentation: url https://mcp.example.com/docs"], missesApproved: ["docs: url https://mcp.example.com/docs"] });
  });

  it("reports a file with no allowlist, one Codex cannot read, and one that is not TOML", async () => {
    await writeLock(approved);
    await deploy('allowed_approval_policies = ["never"]\n');
    expect((await check()).stdout).toMatch(/Weakens the policy:\s+`mcp_servers` is not set, so Codex allows every MCP server\s+`marketplaces.restrict_to_allowed_sources` is not true/);

    await deploy('[marketplaces]\nrestrict_to_allowed_sources = true\n\n[plugins."stanchit-refuses-unlisted-plugin-servers@stanchit"]\nmcp_servers = {}\n\n[mcp_servers.docs.identity]\nurl = { match = "regex", value = ".*" }\n');
    const unreadable = JSON.parse((await check(true)).stdout) as { problems: string[] };
    expect(unreadable.problems).toEqual(["docs: not an entry Codex can read (a regex rule takes `expression` and nothing else)"]);

    await deploy("[mcp_servers.docs\nidentity = 1\n");
    const run = await check(true);
    expect(run.result).toBe(EXIT_DRIFT);
    expect((JSON.parse(run.stdout) as { problems: string[] }).problems).toEqual([expect.stringMatching(/^the deployed file is not valid TOML/)]);
  });
});

describe("policy check against the control plane", () => {
  const TOKEN = "ndrt_test_read_token_0123456789abcdef";
  let server: Server;
  let base = "";
  let answer: { status: number; body: string; location?: string } = { status: 200, body: "{}" };
  const seen: Array<{ url: string; authorization: string | undefined }> = [];

  beforeEach(async () => {
    seen.length = 0;
    server = createServer((request, response) => {
      seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
      response.writeHead(answer.status, { "content-type": "application/json", ...(answer.location ? { location: answer.location } : {}) });
      response.end(answer.body);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  async function approvedPolicy(): Promise<string> {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    await captured(() => runPolicy(options({ client: "claude-code" })));
    return readFile(join(root, "stanchit-policy", "claude-code", "managed-settings.d", "50-stanchit.json"), "utf8");
  }

  const serve = (content: string) => {
    answer = { status: 200, body: JSON.stringify({ files: [{ client: "claude-code", path: "claude-code/managed-settings.d/50-stanchit.json", content }] }) };
  };

  it("compares with the control plane's approvals, sending the read token and the project", async () => {
    const policy = await approvedPolicy();
    serve(policy);
    await writeFile(join(root, "deployed.json"), policy);
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", apiUrl: base, token: TOKEN, project: "web" })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toContain("matches what the control plane approves");
    expect(seen).toEqual([{ url: "/api/v1/policy/allowlists?client=claude-code&project=web", authorization: `Bearer ${TOKEN}` }]);
  });

  it("takes Codex's requirements.toml from the control plane's answer", async () => {
    await writeLock({ pinned: stdio("npx", ["-y", "pinned-server@1.2.3"]) });
    await captured(() => runPolicy(options({ client: "codex" })));
    const toml = await readFile(join(root, "stanchit-policy", "codex", "requirements.toml"), "utf8");
    answer = { status: 200, body: JSON.stringify({ files: [{ client: "codex", path: "codex/requirements.toml", content: toml }] }) };
    await writeFile(join(root, "deployed.toml"), toml);
    const run = await captured(() => runPolicy(options({ action: "check", client: "codex", deployed: "deployed.toml", apiUrl: base, token: TOKEN })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toContain("the deployed codex policy matches what the control plane approves");
  });

  it("fails when the deployed file allows what the control plane does not approve", async () => {
    const policy = await approvedPolicy();
    serve(policy);
    const loose = JSON.parse(policy) as { allowedMcpServers: unknown[] };
    loose.allowedMcpServers.push({ serverCommand: ["npx", "-y", "unreviewed"] });
    await writeFile(join(root, "deployed.json"), JSON.stringify(loose));
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", apiUrl: base, token: TOKEN })));
    expect(run.result).toBe(EXIT_DRIFT);
    expect(run.stdout).toMatch(/differs from what the control plane approves[\s\S]*command: npx -y unreviewed/);
  });

  it("reports a refusal without printing the token", async () => {
    await writeFile(join(root, "deployed.json"), "{}");
    answer = { status: 403, body: JSON.stringify({ error: { message: `token ${TOKEN} may not read this` } }) };
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", apiUrl: base, token: TOKEN })));
    expect(run.result).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toMatch(/answered 403/);
    expect(run.stderr).not.toContain(TOKEN);
  });

  it("needs a token, refuses plain http to another machine, and never follows a redirect", async () => {
    await writeFile(join(root, "deployed.json"), "{}");
    const saved = process.env["STANCHIT_TOKEN"];
    delete process.env["STANCHIT_TOKEN"];
    try {
      const noToken = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", apiUrl: base })));
      expect(noToken.result).toBe(EXIT_INCOMPLETE);
      expect(noToken.stderr).toMatch(/needs a read token/);
    } finally {
      if (saved !== undefined) process.env["STANCHIT_TOKEN"] = saved;
    }
    const plain = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", apiUrl: "http://control.example.com", token: TOKEN })));
    expect(plain.result).toBe(EXIT_INCOMPLETE);
    expect(plain.stderr).toMatch(/https/);
    answer = { status: 302, body: "", location: "http://127.0.0.1:1/elsewhere" };
    const redirected = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json", apiUrl: base, token: TOKEN })));
    expect(redirected.result).toBe(EXIT_INCOMPLETE);
    expect(seen).toHaveLength(1);
  });
});

describe("policy --wrap", () => {
  const wrap = { command: ["npx", "-y", "stanchit@0.17.0"], lock: "/etc/stanchit/mcp.lock" };
  const DROP_IN = "stanchit-policy/claude-code/managed-settings.d/50-stanchit.json";

  it("allows each stdio server only as started through stanchit run, and a remote one by its URL", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]), remote: http("https://mcp.example.com/mcp") });
    const run = await captured(() => runPolicy(options({ client: "claude-code", wrap })));
    expect(run.result).toBe(EXIT_CLEAN);
    const file = JSON.parse(await readFile(join(root, DROP_IN), "utf8"));
    expect(file.allowedMcpServers).toEqual([
      { serverCommand: ["npx", "-y", "stanchit@0.17.0", "run", "--server", "memory", "--lock", "/etc/stanchit/mcp.lock", "--", "npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"] },
      { serverUrl: "https://mcp.example.com/mcp" },
    ]);
    expect(await readFile(join(root, "stanchit-policy/README.md"), "utf8")).toMatch(/## Started through stanchit run[\s\S]*"--lock","\/etc\/stanchit\/mcp\.lock"/);
  });

  it("still names the server's own package when its version floats, not stanchit's", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory"]) });
    const run = await captured(() => runPolicy(options({ client: "claude-code", wrap, json: true })));
    const floating = JSON.parse(run.stdout).floating as Array<{ subject: string; asked: string }>;
    expect(floating.map((note) => note.subject)).toEqual(["memory"]);
    expect(JSON.stringify(floating)).not.toMatch(/stanchit@/);
  });

  it("refuses a lock path that is not absolute, which each client would read from a different place", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    const run = await captured(() => runPolicy(options({ client: "claude-code", wrap: { ...wrap, lock: "mcp.lock" } })));
    expect(run.result).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toMatch(/absolute path/);
  });

  it("checks a deployed wrapped policy against the lock with --wrap, and calls it drift without", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    await captured(() => runPolicy(options({ client: "claude-code", wrap })));
    const deployed = join(root, DROP_IN);
    expect((await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed, wrap })))).result).toBe(EXIT_CLEAN);
    expect((await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed })))).result).toBe(EXIT_DRIFT);
  });

  it("with --enforce, writes run --enforce into every wrapped server and says what it adds", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]), remote: http("https://mcp.example.com/mcp") });
    const run = await captured(() => runPolicy(options({ client: "claude-code", wrap: { ...wrap, enforce: true } })));
    expect(run.result).toBe(EXIT_CLEAN);
    const file = JSON.parse(await readFile(join(root, DROP_IN), "utf8"));
    expect(file.allowedMcpServers).toEqual([
      { serverCommand: ["npx", "-y", "stanchit@0.17.0", "run", "--enforce", "--server", "memory", "--lock", "/etc/stanchit/mcp.lock", "--", "npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"] },
      { serverUrl: "https://mcp.example.com/mcp" },
    ]);
    const readme = await readFile(join(root, "stanchit-policy/README.md"), "utf8");
    expect(readme).toMatch(/"run","--enforce","--server","memory"/);
    expect(readme).toMatch(/The wrapper runs as `run --enforce`[\s\S]*A remote server keeps its URL, and\nnothing filters what it lists/);
    expect(readme).toMatch(/--wrap --wrap-lock \/etc\/stanchit\/mcp\.lock --enforce\./);
    expect(readme).not.toMatch(/It never refuses a server/);
  });

  it("without --enforce, writes exactly what it wrote before", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    await captured(() => runPolicy(options({ client: "claude-code", wrap })));
    const readme = await readFile(join(root, "stanchit-policy/README.md"), "utf8");
    expect(readme).toContain(`The wrapper starts the server at once with the client's own stdin and stdout, so nothing of the
protocol passes through it. While the server runs, it compares the command, the artifact behind it
and any code-loading variables (\`NODE_OPTIONS\`, \`LD_PRELOAD\`) with \`/etc/stanchit/mcp.lock\`, and
writes what differs to stderr, which the client keeps in its MCP logs. It never refuses a server;
the policy does that. Deploy the lock to \`/etc/stanchit/mcp.lock\` on every machine, beside the policy.`);
    expect(readme).toContain('"args": ["-y","stanchit@0.17.0","run","--server","memory","--lock","/etc/stanchit/mcp.lock","--","npx","-y","@modelcontextprotocol/server-memory@2.2.2"]');
    expect(readme).toContain("The client enforces it;\nStanchit is not involved at runtime.");
    expect(readme).toContain("- Windows: `C:\\Program Files\\ClaudeCode\\managed-settings.d\\`");
  });

  it("names a server the lock agreed to leave unaudited, which run --enforce will refuse at launch", async () => {
    const lock = lockWith({ memory: { config: configured("memory", stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"])), surface: surface() } });
    lock.unaudited = { private: { transport: { type: "stdio", command: "node", args: ["private.js"] } } };
    await writeLockfile(join(root, "mcp.lock"), lock);
    const run = await captured(() => runPolicy(options({ client: "claude-code", wrap: { ...wrap, enforce: true } })));
    expect(run.stdout).toMatch(/refused at launch by run --enforce[\s\S]*private: audit it with `stanchit review`/);
    const json = await captured(() => runPolicy(options({ client: "claude-code", wrap: { ...wrap, enforce: true }, json: true })));
    expect(JSON.parse(json.stdout).refusedAtLaunch).toEqual(["private"]);
    // Without --enforce, nothing new is said, and the JSON is as it was.
    const plain = await captured(() => runPolicy(options({ client: "claude-code", wrap, json: true })));
    expect(JSON.parse(plain.stdout)).not.toHaveProperty("refusedAtLaunch");
  });

  it.each(["claude-code", "copilot", "cursor", "codex"] as const)("checks a deployed %s policy with or without --enforce as it should", async (client) => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    const file = { "claude-code": DROP_IN, copilot: "stanchit-policy/copilot/managed-settings.json", cursor: "stanchit-policy/cursor/permissions.json", codex: "stanchit-policy/codex/requirements.toml" }[client];
    const check = async (deployedWrap: typeof wrap & { enforce?: boolean }, checkWrap: typeof wrap & { enforce?: boolean }) => {
      await captured(() => runPolicy(options({ client, wrap: deployedWrap, out: "deployed" })));
      return captured(() => runPolicy(options({ action: "check", client, deployed: join(root, file.replace("stanchit-policy", "deployed")), wrap: checkWrap })));
    };
    // A plain check accepts a deployment that enforces, and one that does not.
    expect((await check({ ...wrap, enforce: true }, wrap)).result).toBe(EXIT_CLEAN);
    expect((await check(wrap, wrap)).result).toBe(EXIT_CLEAN);
    // An enforcing check accepts only a deployment that enforces, and says why the other fails.
    expect((await check({ ...wrap, enforce: true }, { ...wrap, enforce: true })).result).toBe(EXIT_CLEAN);
    const plain = await check(wrap, { ...wrap, enforce: true });
    expect(plain.result).toBe(EXIT_DRIFT);
    expect(plain.stdout).toMatch(/without --enforce, so nothing refuses a server that differs from the lock or withholds what it lists/);
  });

  it("cannot check against the control plane yet, which builds its policies unwrapped", async () => {
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "x.json", wrap, apiUrl: "https://api.example.com" })));
    expect(run.result).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toMatch(/--wrap and --api/);
  });
});

describe.skipIf(process.platform === "win32")("policy export and links a checkout commits", () => {
  const files = { files: stdio("npx", ["-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "./src"]) };

  it("does not write through a link at a file it writes", async () => {
    await writeLock(files);
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), "[core]\n");
    await mkdir(join(root, "stanchit-policy", "cursor"), { recursive: true });
    await symlink(join(root, ".git", "config"), join(root, "stanchit-policy", "cursor", "dashboard-allowlist.txt"));
    const { result, stderr } = await captured(() => runPolicy(options({})));
    expect(result).toBe(EXIT_INCOMPLETE);
    expect(stderr).toMatch(/stanchit-policy\/cursor\/dashboard-allowlist\.txt is a symbolic link/);
    expect(await readFile(join(root, ".git", "config"), "utf8")).toBe("[core]\n");
  });

  it("does not write into a linked folder, whether the output folder or one inside it", async () => {
    await writeLock(files);
    const elsewhere = await mkdtemp(join(tmpdir(), "stanchit-elsewhere-"));
    try {
      await symlink(elsewhere, join(root, "stanchit-policy"));
      expect((await captured(() => runPolicy(options({})))).result).toBe(EXIT_INCOMPLETE);
      await rm(join(root, "stanchit-policy"));
      await mkdir(join(root, "stanchit-policy"));
      await symlink(elsewhere, join(root, "stanchit-policy", "claude-code"));
      expect((await captured(() => runPolicy(options({})))).result).toBe(EXIT_INCOMPLETE);
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("replaces what it wrote before, and leaves nothing beside it", async () => {
    await writeLock(files);
    expect((await captured(() => runPolicy(options({})))).result).toBe(EXIT_CLEAN);
    const first = await filesUnder(join(root, "stanchit-policy"));
    expect((await captured(() => runPolicy(options({})))).result).toBe(EXIT_CLEAN);
    expect(await filesUnder(join(root, "stanchit-policy"))).toEqual(first);
  });
});

describe("policy export with plugins", () => {
  const COMMIT = "9c1e".padEnd(40, "0");
  const KEY = "plugin:formatter@acme-tools";

  function pinnedPlugin(marketplace: LockedMarketplaceSource): LockedPlugin {
    return reseal({
      kind: "plugin",
      source: { client: "claude-code", file: ".claude/settings.json", scope: "project" },
      marketplace: { source: marketplace, commit: COMMIT },
      origin: { type: "relative", path: "plugins/formatter", commit: COMMIT },
      files: { "marketplace-entry.json": `sha256:${"1".repeat(64)}` },
      digest: "",
    } as LockedPlugin) as LockedPlugin;
  }

  async function writePluginLock(plugins: Record<string, LockedSubject>): Promise<void> {
    const base = lockWith({ pinned: { config: configured("pinned", stdio("npx", ["-y", "pinned-server@1.2.3"])), surface: surface() } });
    await writeLockfile(join(root, "mcp.lock"), { ...base, subjects: { ...base.subjects, ...plugins } });
  }

  const claudeFile = async () =>
    JSON.parse(await readFile(join(root, "stanchit-policy", "claude-code", "managed-settings.d", "50-stanchit.json"), "utf8")) as { strictKnownMarketplaces: unknown[]; disableCommandPluginSources: boolean };

  it("allows the marketplace a pinned plugin comes from, as declared, and passes --strict when it is declared at a commit", async () => {
    await writePluginLock({ [KEY]: pinnedPlugin({ source: "github", repo: "acme/tools", ref: COMMIT }) });
    const run = await captured(() => runPolicy(options({ strict: true })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toContain("Policy for 1 approved server(s) and 1 approved plugin(s)");
    expect(await claudeFile()).toMatchObject({ strictKnownMarketplaces: [{ source: "github", repo: "acme/tools", ref: COMMIT }], disableCommandPluginSources: true });
    const readme = await readFile(join(root, "stanchit-policy", "README.md"), "utf8");
    expect(readme).toContain("`strictKnownMarketplaces` lists the marketplace each approved plugin comes from");
    expect(readme).toContain("paste these keys there instead");
  });

  it("names a marketplace on a branch and one in the repository, and fails --strict on both", async () => {
    await writePluginLock({
      [KEY]: pinnedPlugin({ source: "github", repo: "acme/tools", ref: "main" }),
      "plugin:local@in-repo": pinnedPlugin({ source: "directory", path: "./plugins" }),
    });
    const run = await captured(() => runPolicy(options({})));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toMatch(/Left out of every policy[\s\S]*plugin:local@in-repo: its marketplace is a folder in the repository/);
    expect(run.stdout).toMatch(/Allowed, with what a plugin installs left to a branch or a registry:\s+plugin:formatter@acme-tools: marketplace github acme\/tools at main, which can change/);
    expect((await claudeFile()).strictKnownMarketplaces).toEqual([{ source: "github", repo: "acme/tools", ref: "main" }]);
    expect((await captured(() => runPolicy(options({ strict: true })))).result).toBe(EXIT_DRIFT);
  });

  it("leaves a Devin plugin out of every policy and says why, and turns Codex's plugin server filter on with no Codex plugin approved", async () => {
    const devin = "plugin:helper@devin:acme/helper";
    await writePluginLock({ [devin]: pinnedPlugin({ source: "github", repo: "acme/helper" }) });
    const run = await captured(() => runPolicy(options({})));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toMatch(/Left out of every policy[\s\S]*plugin:helper@devin:acme\/helper: Devin's plugin policy is a manifest kept in Devin's web app, not a file this export can write/);
    expect(run.stdout).toContain("a manifest it cannot fetch is not enforced for that session; Devin's plugins are not covered by any file here");
    const toml = await readFile(join(root, "stanchit-policy", "codex", "requirements.toml"), "utf8");
    expect(toml).toContain('[plugins."stanchit-refuses-unlisted-plugin-servers@stanchit"]\nmcp_servers = {}\n');
    const readme = await readFile(join(root, "stanchit-policy", "README.md"), "utf8");
    expect(readme).toContain("with no Codex plugin approved, a plugin that doesn't exist gets an empty one");
    expect((await captured(() => runPolicy(options({ strict: true })))).result).toBe(EXIT_DRIFT);
  });

  it("under --wrap, leaves out a plugin's stdio server, which the plugin starts itself, and does not also call it floating", async () => {
    const server = `${KEY} › helper`;
    const helper = buildLockedServer(
      { name: server, source: { client: "claude-code", file: `${KEY} › .mcp.json`, scope: "project", plugin: KEY }, transport: stdio("npx", ["-y", "@acme/helper-mcp"]) },
      surface(),
    );
    await writePluginLock({ [KEY]: pinnedPlugin({ source: "github", repo: "acme/tools", ref: COMMIT }), [server]: helper });
    const plain = JSON.parse((await captured(() => runPolicy(options({ client: "claude-code", json: true })))).stdout) as { floating: Array<{ subject: string; kind: string }> };
    expect(plain.floating).toEqual([{ subject: server, kind: "plugin-server", asked: "@acme/helper-mcp" }]);
    const wrapped = JSON.parse((await captured(() => runPolicy(options({ client: "claude-code", json: true, wrap: { command: ["npx", "-y", "stanchit@0.24.0"], lock: "/etc/stanchit/mcp.lock" } })))).stdout) as {
      floating: unknown[];
      skipped: Array<{ subject: string; reason: string }>;
    };
    expect(wrapped.floating).toEqual([]);
    expect(wrapped.skipped).toEqual([{ subject: server, kind: "plugin-server", reason: expect.stringMatching(/cannot be changed to start through stanchit run/) }]);
  });

  it("fails policy check on a deployed Claude Code file that lets plugins come from any marketplace", async () => {
    await writePluginLock({ [KEY]: pinnedPlugin({ source: "github", repo: "acme/tools", ref: COMMIT }) });
    await captured(() => runPolicy(options({ client: "claude-code" })));
    const deployed = (await claudeFile()) as unknown as Record<string, unknown>;
    delete deployed["strictKnownMarketplaces"];
    await writeFile(join(root, "deployed.json"), JSON.stringify(deployed));
    const run = await captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: "deployed.json" })));
    expect(run.result).toBe(EXIT_DRIFT);
    expect(run.stdout).toMatch(/Weakens the policy:\s+`strictKnownMarketplaces` is not set, so plugins may come from any marketplace/);
  });
});

/*
 * Fixed in this release: with nothing approved, 0.23.0 wrote a Codex file with no `mcp_servers`
 * table, which Codex reads as allowing every server, while `policy export` said every file refused
 * every server. The old file is kept here as written, to show `policy check` calling it what it is.
 */
describe("Codex with nothing approved", () => {
  const BEFORE = "# MCP servers approved in Stanchit. Merge into requirements.toml; servers not listed here are disabled.\n";

  it("is exported as an empty allowlist that refuses every server, where 0.23.0's file allowed every one", async () => {
    await writeLockfile(join(root, "mcp.lock"), lockWith({}));
    const run = await captured(() => runPolicy(options({ client: "codex" })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toContain("Nothing is approved, so every file here refuses every MCP server");
    const written = await readFile(join(root, "stanchit-policy", "codex", "requirements.toml"), "utf8");
    expect(written).not.toBe(BEFORE);
    expect(written).toContain("\nmcp_servers = {}\n");

    const check = () => captured(() => runPolicy(options({ action: "check", client: "codex", deployed: "requirements.toml" })));
    await writeFile(join(root, "requirements.toml"), written, "utf8");
    expect((await check()).result).toBe(EXIT_CLEAN);
    await writeFile(join(root, "requirements.toml"), BEFORE, "utf8");
    const old = await check();
    expect(old.result).toBe(EXIT_DRIFT);
    expect(old.stdout).toMatch(/Weakens the policy:\s+`mcp_servers` is not set, so Codex allows every MCP server/);
  });
});

describe("policy export --hook", () => {
  const claudePath = () => join(root, "stanchit-policy", "claude-code", "managed-settings.d", "50-stanchit.json");
  const hook = { command: "stanchit hook claude-code" };

  it("adds the PreToolUse hook to Claude Code's file, for every MCP tool, with a 10 second timeout", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    const run = await captured(() => runPolicy(options({ hook })));
    expect(run.result).toBe(EXIT_CLEAN);
    const settings = JSON.parse(await readFile(claudePath(), "utf8")) as Record<string, unknown>;
    expect(settings["hooks"]).toEqual({ PreToolUse: [{ matcher: "mcp__.*", hooks: [{ type: "command", command: "stanchit hook claude-code", timeout: 10 }] }] });
    expect(run.stdout).toContain("Claude Code's file runs stanchit hook claude-code before every MCP tool call");
    // Only Claude Code's file runs it.
    expect(await readFile(join(root, "stanchit-policy", "copilot", "managed-settings.json"), "utf8")).not.toContain("hooks");
    const readme = await readFile(join(root, "stanchit-policy", "README.md"), "utf8");
    expect(readme).toContain("## The runtime hook (Claude Code)");
    expect(readme).toContain("The control plane is never in a call's path");
    expect(readme).not.toContain("Stanchit is not involved at runtime");
  });

  it("runs the command it is given, as device management installs stanchit", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    const run = await captured(() => runPolicy(options({ client: "claude-code", hook: { command: "/usr/local/bin/stanchit hook claude-code" }, json: true })));
    expect(run.result).toBe(EXIT_CLEAN);
    expect((JSON.parse(run.stdout) as { hook: string }).hook).toBe("/usr/local/bin/stanchit hook claude-code");
    const settings = JSON.parse(await readFile(claudePath(), "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command).toBe("/usr/local/bin/stanchit hook claude-code");
  });

  it("writes every file and the README byte for byte as without it, but for the hook", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]), remote: http("https://mcp.example.com/mcp") });
    await captured(() => runPolicy(options({ out: "plain" })));
    await captured(() => runPolicy(options({ out: "hooked", hook })));
    const files = await filesUnder(join(root, "plain"));
    expect(await filesUnder(join(root, "hooked"))).toEqual(files);
    for (const file of files) {
      const plain = await readFile(join(root, "plain", file), "utf8");
      const hooked = await readFile(join(root, "hooked", file), "utf8");
      if (file === "README.md" || file.startsWith("claude-code/")) continue;
      expect(hooked).toBe(plain);
    }
    const { hooks: _hooks, ...rest } = JSON.parse(await readFile(join(root, "hooked", "claude-code/managed-settings.d/50-stanchit.json"), "utf8")) as Record<string, unknown>;
    expect(`${JSON.stringify(rest, null, 2)}\n`).toBe(await readFile(join(root, "plain", "claude-code/managed-settings.d/50-stanchit.json"), "utf8"));
    const plainReadme = await readFile(join(root, "plain", "README.md"), "utf8");
    expect(plainReadme).toContain("The client enforces it;\nStanchit is not involved at runtime.");
    expect(plainReadme).not.toContain("hook");
  });

  it("refuses --hook when no Claude Code file is written", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    const run = await captured(() => runPolicy(options({ client: "cursor", hook })));
    expect(run.result).toBe(EXIT_INCOMPLETE);
    expect(run.stderr).toContain("--hook goes into Claude Code's managed settings");
  });

  it("checks that a deployed Claude Code file runs the hook, with --hook", async () => {
    await writeLock({ memory: stdio("npx", ["-y", "@modelcontextprotocol/server-memory@2.2.2"]) });
    await captured(() => runPolicy(options({ client: "claude-code" })));
    const plain = await readFile(claudePath(), "utf8");
    await captured(() => runPolicy(options({ client: "claude-code", hook })));
    const hooked = await readFile(claudePath(), "utf8");
    const check = (file: string, withHook: boolean) => captured(() => runPolicy(options({ action: "check", client: "claude-code", deployed: file, ...(withHook ? { hook } : {}) })));
    await writeFile(join(root, "plain.json"), plain);
    await writeFile(join(root, "hooked.json"), hooked);
    expect((await check("hooked.json", true)).result).toBe(EXIT_CLEAN);
    // Without --hook, a deployed file is compared as it always was, hook or not.
    expect((await check("hooked.json", false)).result).toBe(EXIT_CLEAN);
    expect((await check("plain.json", false)).result).toBe(EXIT_CLEAN);
    const missing = await check("plain.json", true);
    expect(missing.result).toBe(EXIT_DRIFT);
    expect(missing.stdout).toMatch(/Weakens the policy:\s+the `PreToolUse` hook `stanchit hook claude-code` for `mcp__\.\*` is not set/);
    expect((await captured(() => runPolicy(options({ action: "check", client: "copilot", deployed: "plain.json", hook })))).result).toBe(EXIT_INCOMPLETE);
  });
});
