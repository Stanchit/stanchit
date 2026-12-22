/**
 * The plugin sandbox, without Docker: what is written (the tar, held to the pin), how a server is
 * started (the `docker run` arguments, and each client's filling of its definition), what is
 * cleaned up, and when it runs at all. `plugin-sandbox-docker.test.ts` runs the same against Docker
 * where there is one; `plugin-sandbox-lock.test.ts` is what the lock does with a measurement.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashContent, sha256 } from "../src/lock/files";
import type { TreeEntry } from "../src/plugins/tree";
import {
  CONTAINER_PATHS,
  DockerSandbox,
  extractArgs,
  fillValue,
  imageFor,
  pluginTar,
  runArgs,
  SANDBOX_IMAGES,
  SANDBOX_LABEL,
  sandboxLaunch,
  sandboxOwner,
  sandboxRefusal,
  staleResources,
  STALE_AFTER_MS,
  type SandboxLaunch,
} from "../src/plugins/sandbox";
import { readTar } from "./sandbox-fixtures";

const file = (path: string, text: string | Buffer): TreeEntry => {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
  return { path, kind: "file", size: bytes.length, read: async () => bytes };
};
const link = (path: string, target: string): TreeEntry => ({ path, kind: "symlink", target });

/** A file map as `hashTree` pins it, with the marketplace's entry beside the plugin's files. */
async function pinned(entries: readonly TreeEntry[]): Promise<Record<string, string>> {
  const files: Record<string, string> = { "marketplace-entry.json": sha256(Buffer.from("{}")) };
  for (const entry of entries) {
    if (entry.kind === "file") files[entry.path] = hashContent(await entry.read(), entry.path);
    if (entry.kind === "symlink") files[entry.path] = sha256(Buffer.from(`symlink ${entry.target}`, "utf8"));
    if (entry.kind === "submodule") files[entry.path] = sha256(Buffer.from(`submodule ${entry.commit}`, "utf8"));
  }
  return files;
}

const PLUGIN: TreeEntry[] = [
  file(".claude-plugin/plugin.json", '{"name":"linear"}'),
  file(".mcp.json", '{"mcpServers":{}}'),
  file("mcp/dist/server.cjs", "console.log('hi')\n"),
  file("mcp/tools.json", "[]"),
  link("mcp/current", "dist"),
];

describe("pluginTar", () => {
  it("holds exactly the pinned files, every file and folder 0555 and owned by root, and not the marketplace's entry", async () => {
    const written = await pluginTar(PLUGIN, await pinned(PLUGIN));
    if (!written.ok) throw new Error(written.reason);
    const entries = readTar(written.tar);
    expect(entries.map((entry) => `${entry.type} ${entry.path}`)).toEqual([
      "directory .claude-plugin/",
      "directory mcp/",
      "directory mcp/dist/",
      "file .claude-plugin/plugin.json",
      "file .mcp.json",
      "symlink mcp/current",
      "file mcp/dist/server.cjs",
      "file mcp/tools.json",
    ]);
    for (const entry of entries.filter((candidate) => candidate.type !== "symlink")) {
      expect(entry.mode).toBe(0o555);
      expect([entry.uid, entry.gid]).toEqual([0, 0]);
    }
    expect(entries.find((entry) => entry.path === "mcp/current")?.linkname).toBe("dist");
    expect(entries.find((entry) => entry.path === "mcp/dist/server.cjs")?.body.toString("utf8")).toBe("console.log('hi')\n");
    expect(written.paths).not.toContain("marketplace-entry.json");
    expect(written.paths).toHaveLength(5);
  });

  it("writes the bytes fetched, which may have CRLF where the pin hashed LF", async () => {
    const crlf = [file("server.mjs", "console.log(1);\r\nconsole.log(2);\r\n")];
    const written = await pluginTar(crlf, await pinned([file("server.mjs", "console.log(1);\nconsole.log(2);\n")]));
    if (!written.ok) throw new Error(written.reason);
    expect(readTar(written.tar).find((entry) => entry.path === "server.mjs")?.body.toString("utf8")).toBe("console.log(1);\r\nconsole.log(2);\r\n");
  });

  // A shell keeps the CR, so a script it runs is pinned as its bytes: CRLF is not the LF that was pinned.
  it("refuses a shell script fetched with CRLF where the pin has LF", async () => {
    const written = await pluginTar([file("run.sh", "echo a\r\necho b\r\n")], await pinned([file("run.sh", "echo a\necho b\n")]));
    expect(written).toEqual({ ok: false, reason: "run.sh reads differently from its pin" });
  });

  it("names a path longer than the ustar field, or not ASCII, in an extended header", async () => {
    const deep = `${"nested/".repeat(20)}server.cjs`;
    const entries = [file(deep, "x"), file("tools/café.json", "{}")];
    const written = await pluginTar(entries, await pinned(entries));
    if (!written.ok) throw new Error(written.reason);
    const read = readTar(written.tar).filter((entry) => entry.type === "file");
    expect(read.map((entry) => entry.path)).toEqual([deep, "tools/café.json"]);
  });

  it("refuses bytes that read differently from their hash, and starts nothing", async () => {
    const files = await pinned(PLUGIN);
    const changed = PLUGIN.map((entry) => (entry.path === "mcp/dist/server.cjs" ? file(entry.path, "console.log('changed')\n") : entry));
    expect(await pluginTar(changed, files)).toEqual({ ok: false, reason: "mcp/dist/server.cjs reads differently from its pin" });
  });

  it("refuses a link whose target changed since it was pinned", async () => {
    const files = await pinned(PLUGIN);
    const moved = PLUGIN.map((entry) => (entry.path === "mcp/current" ? link("mcp/current", "tools.json") : entry));
    expect(await pluginTar(moved, files)).toEqual({ ok: false, reason: "mcp/current reads differently from its pin" });
  });

  it("refuses a path the pin does not hold, and a pinned path that was not fetched again", async () => {
    const files = await pinned(PLUGIN);
    expect(await pluginTar([...PLUGIN, file("extra.js", "x")], files)).toEqual({ ok: false, reason: "extra.js is not one of the files pinned" });
    expect(await pluginTar(PLUGIN.slice(1), files)).toEqual({ ok: false, reason: ".claude-plugin/plugin.json is pinned and was not fetched again" });
  });

  it("refuses a link that leaves the plugin", async () => {
    const entries = [...PLUGIN, link("escape", "../../etc")];
    expect(await pluginTar(entries, await pinned(entries))).toEqual({ ok: false, reason: "escape is a symbolic link to ../../etc, outside the plugin" });
    const absolute = [...PLUGIN, link("escape", "/etc/passwd")];
    expect(await pluginTar(absolute, await pinned(absolute))).toEqual({ ok: false, reason: "escape is a symbolic link to /etc/passwd, outside the plugin" });
  });

  it("refuses a submodule, whose files were never fetched", async () => {
    const entries: TreeEntry[] = [...PLUGIN, { path: "vendor/lib", kind: "submodule", commit: "a".repeat(40) }];
    expect(await pluginTar(entries, await pinned(entries))).toEqual({ ok: false, reason: "vendor/lib is a git submodule, whose files were never fetched" });
  });

  it("refuses a file reached through a link, which would be written wherever the link points", async () => {
    const entries = [link("lib", "mcp"), file("lib/x.js", "x"), file("mcp/y.js", "y")];
    expect(await pluginTar(entries, await pinned(entries))).toEqual({ ok: false, reason: "lib/x.js is reached through the symbolic link lib" });
  });

  it("refuses a path that leaves the plugin, and a file that cannot be read again", async () => {
    const files = await pinned(PLUGIN);
    expect((await pluginTar([...PLUGIN, file("../outside", "x")], files)).ok).toBe(false);
    const unreadable: TreeEntry = { path: "mcp/tools.json", kind: "file", size: 2, read: async () => Promise.reject(new Error("gone")) };
    expect(await pluginTar(PLUGIN.map((entry) => (entry.path === "mcp/tools.json" ? unreadable : entry)), files)).toEqual({ ok: false, reason: "mcp/tools.json could not be read again" });
  });

});

describe("filling a definition, client by client", () => {
  it("fills Claude Code's own variables with the sandbox's folders, a default with its default, and anything else with nothing", () => {
    const fill = (text: string) => fillValue(text, "claude-code", CONTAINER_PATHS);
    expect(fill("${CLAUDE_PLUGIN_ROOT}/server.cjs")).toEqual({ ok: true, value: "/plugin/server.cjs" });
    expect(fill("${CLAUDE_PLUGIN_DATA}/cache")).toEqual({ ok: true, value: "/data/cache" });
    expect(fill("${CLAUDE_PROJECT_DIR}")).toEqual({ ok: true, value: "/project" });
    expect(fill("--level=${LOG_LEVEL:-info}")).toEqual({ ok: true, value: "--level=info" });
    // Nothing from this machine: a variable the client does not fill is empty, however it is set here.
    expect(fill("--token=${GITHUB_TOKEN}")).toEqual({ ok: true, value: "--token=" });
    expect(fill("${HOME}/x")).toEqual({ ok: true, value: "/x" });
  });

  it("does not measure a definition that needs an install-time setting", () => {
    expect(fillValue("--key=${user_config.api_key}", "claude-code", CONTAINER_PATHS)).toEqual({
      ok: false,
      reason: "it uses ${user_config.api_key}, a setting each user gives the plugin when installing it, which nothing here can supply",
    });
  });

  it("leaves Codex's reading as written, as Codex does", () => {
    expect(fillValue("${CLAUDE_PLUGIN_ROOT}/server.cjs", "codex", CONTAINER_PATHS)).toEqual({ ok: true, value: "${CLAUDE_PLUGIN_ROOT}/server.cjs" });
    expect(fillValue("${user_config.key}", "codex", CONTAINER_PATHS)).toEqual({ ok: true, value: "${user_config.key}" });
  });

  it("fills Copilot's and Devin's spellings of the plugin's folders", () => {
    for (const name of ["PLUGIN_ROOT", "COPILOT_PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT"]) expect(fillValue(`\${${name}}/s.js`, "copilot", CONTAINER_PATHS)).toEqual({ ok: true, value: "/plugin/s.js" });
    expect(fillValue("${COPILOT_PLUGIN_DATA}", "copilot", CONTAINER_PATHS)).toEqual({ ok: true, value: "/data" });
    expect(fillValue("${PLUGIN_DATA}", "devin", CONTAINER_PATHS)).toEqual({ ok: true, value: "/data" });
    expect(fillValue("${CLAUDE_PLUGIN_ROOT}/s.js", "devin", CONTAINER_PATHS)).toEqual({ ok: true, value: "/plugin/s.js" });
    // Claude Code does not fill Copilot's.
    expect(fillValue("${PLUGIN_ROOT}/s.js", "claude-code", CONTAINER_PATHS)).toEqual({ ok: true, value: "/s.js" });
  });

  it("starts the server where its client would, with the variables its client exports and the definition's own", () => {
    const definition = { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.cjs"], env: { MODE: "${MODE:-offline}", TOKEN: "${API_TOKEN}" } };
    const claude = sandboxLaunch("claude-code", definition);
    expect(claude).toEqual({
      ok: true,
      launch: {
        image: "node",
        command: "node",
        args: ["/plugin/server.cjs"],
        env: { CLAUDE_PLUGIN_ROOT: "/plugin", CLAUDE_PLUGIN_DATA: "/data", CLAUDE_PROJECT_DIR: "/project", MODE: "offline", TOKEN: "", HOME: "/home/sandbox" },
        cwd: "/project",
      },
    });
    const copilot = sandboxLaunch("copilot", definition);
    expect(copilot.ok && copilot.launch.cwd).toBe("/plugin");
    expect(copilot.ok && Object.keys(copilot.launch.env).sort()).toEqual(["COPILOT_PLUGIN_DATA", "COPILOT_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "HOME", "MODE", "PLUGIN_DATA", "PLUGIN_ROOT", "TOKEN"].sort());
    const codex = sandboxLaunch("codex", definition);
    expect(codex.ok && codex.launch).toMatchObject({ args: ["${CLAUDE_PLUGIN_ROOT}/server.cjs"], env: { MODE: "${MODE:-offline}", TOKEN: "${API_TOKEN}", HOME: "/home/sandbox" }, cwd: "/project" });
  });

  it("takes a relative cwd from the plugin's folder, and does not measure one outside the sandbox's folders", () => {
    expect(sandboxLaunch("codex", { command: "node", args: ["server.cjs"], cwd: "mcp" })).toMatchObject({ ok: true, launch: { cwd: "/plugin/mcp" } });
    expect(sandboxLaunch("claude-code", { command: "node", cwd: "${CLAUDE_PLUGIN_ROOT}/mcp" })).toMatchObject({ ok: true, launch: { cwd: "/plugin/mcp" } });
    expect(sandboxLaunch("claude-code", { command: "node", cwd: "/opt/server" })).toEqual({ ok: false, reason: "it runs in /opt/server, a folder outside the plugin and the project" });
    expect(sandboxLaunch("claude-code", { command: "node", cwd: "../../etc" })).toEqual({ ok: false, reason: "it runs in ../../etc, a folder outside the plugin and the project" });
    expect(sandboxLaunch("claude-code", { command: "node", cwd: "~/x" })).toEqual({ ok: false, reason: "it runs in ~/x, in a home folder, which the sandbox does not have" });
  });

  it("refuses what it cannot pass on as written", () => {
    expect(sandboxLaunch("claude-code", { url: "https://example.com/mcp" }).ok).toBe(false);
    expect(sandboxLaunch("claude-code", { command: "node", args: [1] })).toEqual({ ok: false, reason: "its args are not a list of strings" });
    expect(sandboxLaunch("claude-code", { command: "node", env: { "A=B": "x" } })).toEqual({ ok: false, reason: 'its env sets "A=B", which is not a variable\'s name' });
    expect(sandboxLaunch("claude-code", { command: "node", envFile: "${CLAUDE_PLUGIN_ROOT}/.env" })).toEqual({ ok: false, reason: "it names an envFile, which is not read here" });
    expect(sandboxLaunch("claude-code", { command: "node", args: ["${user_config.key}"] }).ok).toBe(false);
  });

  it("keeps the sandbox's home, whatever the definition sets", () => {
    const launch = sandboxLaunch("claude-code", { command: "node", env: { HOME: "/root" } });
    expect(launch.ok && launch.launch.env["HOME"]).toBe("/home/sandbox");
  });
});

describe("choosing an image", () => {
  it("runs node, bash and sh, and a file the plugin holds, on Node; bun on Bun", () => {
    expect(imageFor("node", CONTAINER_PATHS)).toEqual({ ok: true, image: "node" });
    expect(imageFor("bash", CONTAINER_PATHS)).toEqual({ ok: true, image: "node" });
    expect(imageFor("sh", CONTAINER_PATHS)).toEqual({ ok: true, image: "node" });
    expect(imageFor("/plugin/bin/server", CONTAINER_PATHS)).toEqual({ ok: true, image: "node" });
    expect(imageFor("./bin/server", CONTAINER_PATHS)).toEqual({ ok: true, image: "node" });
    expect(imageFor("/usr/bin/node", CONTAINER_PATHS)).toEqual({ ok: true, image: "node" });
    expect(imageFor("bun", CONTAINER_PATHS)).toEqual({ ok: true, image: "bun" });
  });

  it("does not measure a command no image has, and says which", () => {
    expect(imageFor("python", CONTAINER_PATHS)).toEqual({ ok: false, reason: "it runs `python`, and no sandbox image has it: the sandbox has Node (on Debian, with bash and sh) and Bun, and no network to install anything else" });
    for (const command of ["python3", "uv", "uvx", "java", "deno"]) expect(imageFor(command, CONTAINER_PATHS).ok).toBe(false);
    expect(imageFor("/opt/tool/server", CONTAINER_PATHS)).toEqual({ ok: false, reason: "it runs /opt/tool/server, which is not in the plugin and is in no sandbox image" });
    expect(sandboxLaunch("claude-code", { command: "python3", args: ["${CLAUDE_PLUGIN_ROOT}/server.py"] })).toMatchObject({ ok: false, reason: expect.stringContaining("`python3`") });
  });

  it("pins both images by the digest of their multi-platform index", () => {
    expect(SANDBOX_IMAGES.node).toMatch(/^node:24\.23\.0-trixie-slim@sha256:[0-9a-f]{64}$/);
    expect(SANDBOX_IMAGES.bun).toMatch(/^oven\/bun:1\.4\.5-slim@sha256:[0-9a-f]{64}$/);
  });
});

const LABELS = { run: "run-1", pid: 4242, host: "laptop", owner: "owner-1" };
const PROXIES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "FTP_PROXY", "ftp_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"];
const LAUNCH: SandboxLaunch = { image: "node", command: "node", args: ["/plugin/server.cjs", "--flag"], env: { CLAUDE_PLUGIN_ROOT: "/plugin", HOME: "/home/sandbox" }, cwd: "/project" };
const valuesOf = (args: readonly string[], flag: string) => args.filter((_, index, all) => all[index - 1] === flag);

describe("docker run arguments", () => {
  it("takes away the network, the root filesystem, privileges and the host's files, and caps what it can use", () => {
    const args = runArgs("vol-1", LAUNCH, LABELS);
    const joined = args.join(" ");
    for (const flag of ["--rm", "--interactive", "--read-only", "--init", "--network none", "--cap-drop ALL", "--security-opt no-new-privileges", "--pids-limit 256", "--memory 512m", "--cpus 1", "--log-driver none", "--pull never", "--user 65534:65534"]) {
      expect(joined).toContain(flag);
    }
    // No bind mount of anything here: one volume, read-only, and folders in memory.
    expect(args).not.toContain("--volume");
    expect(args).not.toContain("-v");
    expect(valuesOf(args, "--mount")).toEqual(["type=volume,src=vol-1,dst=/plugin,readonly,volume-nocopy"]);
    expect(valuesOf(args, "--tmpfs").map((mount) => mount.split(":")[0])).toEqual(["/data", "/home/sandbox", "/tmp", "/project"]);
    expect(args).not.toContain("--privileged");
    expect(valuesOf(args, "--cap-add")).toEqual([]);
  });

  it("passes the launch's variables and nothing of this machine's", () => {
    const previous = process.env["SANDBOX_CANARY"];
    process.env["SANDBOX_CANARY"] = "from-the-host";
    try {
      const args = runArgs("vol-1", LAUNCH, LABELS);
      expect(valuesOf(args, "--env")).toEqual(["CLAUDE_PLUGIN_ROOT=/plugin", "HOME=/home/sandbox", ...PROXIES.map((name) => `${name}=`)]);
      expect(args.join(" ")).not.toContain("from-the-host");
      expect(args).not.toContain("--env-file");
    } finally {
      if (previous === undefined) delete process.env["SANDBOX_CANARY"];
      else process.env["SANDBOX_CANARY"] = previous;
    }
  });

  it("runs the image by digest, under a limit inside the container, with the server's own command after it", () => {
    const args = runArgs("vol-1", LAUNCH, LABELS, 90);
    const image = args.indexOf(SANDBOX_IMAGES.node);
    expect(args[args.indexOf("--entrypoint") + 1]).toBe("timeout");
    expect(args.slice(image + 1)).toEqual(["-s", "KILL", "90", "node", "/plugin/server.cjs", "--flag"]);
    expect(valuesOf(args, "--workdir")).toEqual(["/project"]);
    expect(runArgs("vol-1", { ...LAUNCH, image: "bun", command: "bun" }, LABELS)).toContain(SANDBOX_IMAGES.bun);
  });

  it("labels every container with the run, the process, the host and the owner", () => {
    const labels = [`${SANDBOX_LABEL}=run-1`, `${SANDBOX_LABEL}.pid=4242`, `${SANDBOX_LABEL}.host=laptop`, `${SANDBOX_LABEL}.owner=owner-1`];
    expect(valuesOf(runArgs("vol-1", LAUNCH, LABELS), "--label")).toEqual(labels);
    expect(valuesOf(extractArgs("vol-1", "node", LABELS), "--label")).toEqual(labels);
  });

  /*
   * The docker client adds the `proxies` of its own config to a container's environment unless the
   * run sets those variables, and a proxy address often carries a password. Set to nothing, the
   * client adds none; a proxy the plugin's definition sets itself is its own and is kept.
   */
  it("sets every proxy variable to nothing, so the docker client adds none from its config, unless the definition sets it", () => {
    const own = { ...LAUNCH, env: { ...LAUNCH.env, https_proxy: "http://plugin-proxy:3128" } };
    const env = valuesOf(runArgs("vol-1", own, LABELS), "--env");
    expect(env).toContain("https_proxy=http://plugin-proxy:3128");
    expect(env).not.toContain("https_proxy=");
    for (const name of PROXIES.filter((name) => name !== "https_proxy")) expect(env).toContain(`${name}=`);
    expect(valuesOf(extractArgs("vol-1", "node", LABELS), "--env")).toEqual(PROXIES.map((name) => `${name}=`));
    // Before the image, where docker reads them, and not after it, where the server's command is.
    const args = runArgs("vol-1", LAUNCH, LABELS);
    expect(args.lastIndexOf("--env")).toBeLessThan(args.indexOf(SANDBOX_IMAGES.node));
  });

  it("writes the plugin with GNU tar from the same kind of container, with no network, into the volume alone", () => {
    const args = extractArgs("vol-1", "node", LABELS);
    const joined = args.join(" ");
    for (const flag of ["--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--log-driver none", "--pull never"]) expect(joined).toContain(flag);
    expect(valuesOf(args, "--mount")).toEqual(["type=volume,src=vol-1,dst=/plugin,volume-nocopy"]);
    expect(valuesOf(args, "--env")).toEqual(PROXIES.map((name) => `${name}=`));
    // Root, to own the volume, with the one capability that lets GNU tar write into a 0555 folder it made.
    expect(valuesOf(args, "--cap-add")).toEqual(["DAC_OVERRIDE"]);
    expect(valuesOf(args, "--user")).toEqual(["0:0"]);
    expect(args.slice(args.indexOf(SANDBOX_IMAGES.node) + 4)).toEqual(["tar", "--extract", "--file=-", "--directory=/plugin", "--no-same-owner", "--same-permissions", "--touch", "--delay-directory-restore"]);
  });

  it("gives the docker client the variables that say where its daemon is, and no more", () => {
    const sandbox = new DockerSandbox({ env: { DOCKER_HOST: "unix:///run/user/1000/docker.sock", DOCKER_CONTEXT: "colima", GITHUB_TOKEN: "ghp_secret", SANDBOX_CANARY: "x" } });
    const transport = sandbox.transport("vol-1", LAUNCH);
    expect(transport.command).toBe("docker");
    expect(transport.env).toEqual({ DOCKER_HOST: "unix:///run/user/1000/docker.sock", DOCKER_CONTEXT: "colima" });
    expect(transport.args.join(" ")).not.toContain("ghp_secret");
  });
});

describe("cleaning up what a run left", () => {
  const now = { host: "laptop", owner: "me", time: new Date("2026-12-09T12:00:00Z"), alive: (pid: number) => pid === 100 };
  const made = (id: string, labels: Record<string, string>, minutesAgo = 1) => ({ id, labels, created: new Date(now.time.getTime() - minutesAgo * 60_000) });
  const labelled = (pid: string, host: string, owner = "me") => ({ [SANDBOX_LABEL]: "r1", [`${SANDBOX_LABEL}.pid`]: pid, [`${SANDBOX_LABEL}.host`]: host, [`${SANDBOX_LABEL}.owner`]: owner });

  it("removes what a process of this owner on this host left when it is no longer running", () => {
    expect(staleResources([made("dead", labelled("200", "laptop"))], now)).toEqual(["dead"]);
  });

  it("keeps what a running process here, or another host, is still using", () => {
    expect(staleResources([made("live", labelled("100", "laptop"))], now)).toEqual([]);
    expect(staleResources([made("elsewhere", labelled("200", "ci-runner"))], now)).toEqual([]);
  });

  it("removes anything of this owner's that is older than any run, by the daemon's clock, wherever it was made", () => {
    const old = STALE_AFTER_MS / 60_000 + 1;
    expect(staleResources([made("old", labelled("100", "ci-runner"), old)], now)).toEqual(["old"]);
  });

  // On a shared daemon: another person whose machine has the same name, or whose run is still going.
  it("never removes what another owner made, however old, or on a host of the same name", () => {
    const old = STALE_AFTER_MS / 60_000 + 1;
    expect(staleResources([made("theirs", labelled("200", "laptop", "someone-else"))], now)).toEqual([]);
    expect(staleResources([made("theirs-old", labelled("200", "laptop", "someone-else"), old)], now)).toEqual([]);
    // Made before resources carried an owner.
    const { [`${SANDBOX_LABEL}.owner`]: _, ...unowned } = labelled("200", "laptop");
    expect(staleResources([made("unowned", unowned, old)], now)).toEqual([]);
  });

  // This machine's clock two hours ahead of the daemon's took a minute-old run for a leftover.
  it("judges age by the daemon's clock, and by nothing when the daemon does not say", () => {
    const fresh = made("fresh", labelled("100", "ci-runner"));
    expect(staleResources([fresh], { ...now, time: new Date(now.time.getTime() + 60_000) })).toEqual([]);
    expect(staleResources([made("old", labelled("100", "ci-runner"), STALE_AFTER_MS / 60_000 + 1)], { ...now, time: undefined })).toEqual([]);
  });

  it("never touches anything without the label, however old", () => {
    expect(staleResources([made("postgres", { "com.docker.compose.service": "postgres" }, 10_000), made("other", {}, 10_000)], now)).toEqual([]);
  });
});

describe("the sandbox owner", () => {
  it("is made once, kept owner-only in the config folder, and read back after", async () => {
    const folder = join(await mkdtemp(join(tmpdir(), "stanchit-owner-")), "stanchit");
    try {
      const first = await sandboxOwner(folder);
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(await sandboxOwner(folder)).toBe(first);
      if (process.platform !== "win32") expect((await stat(join(folder, "sandbox-owner"))).mode & 0o777).toBe(0o600);
      // Two users have two config folders, so two owners.
      expect(await sandboxOwner(`${folder}-other`)).not.toBe(first);
    } finally {
      await rm(dirname(folder), { recursive: true, force: true });
      await rm(`${folder}-other`, { recursive: true, force: true });
    }
  });
});

describe("when plugin code is started at all", () => {
  it("only with a person at a terminal, never with CI set, and never with --no-sandbox", () => {
    expect(sandboxRefusal({ env: {}, interactive: true, wanted: true })).toBeUndefined();
    expect(sandboxRefusal({ env: { CI: "false" }, interactive: true, wanted: true })).toBeUndefined();
    expect(sandboxRefusal({ env: { CI: "true" }, interactive: true, wanted: true })).toBe("CI is set, and plugin code is never started on a runner, where nobody watches it");
    expect(sandboxRefusal({ env: { CI: "1" }, interactive: true, wanted: true })).toMatch(/^CI is set/);
    expect(sandboxRefusal({ env: {}, interactive: false, wanted: true })).toBe("it is started only when a person runs init or review at a terminal, and this run has none");
    expect(sandboxRefusal({ env: {}, interactive: true, wanted: false })).toBe("--no-sandbox was given");
  });
});
