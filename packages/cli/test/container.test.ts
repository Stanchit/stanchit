/**
 * `--container`, without Docker: which servers are started in a container and how, every reason one
 * is not, what the `docker run` command holds and does not, what of the project is copied, and what
 * the flag and the variable say. `container-docker.test.ts` runs the same against Docker.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureAll } from "../src/audit";
import { askToStart } from "../src/commands/launches";
import { containerSetting } from "../src/commands/options";
import type { ConfiguredStdio } from "../src/config/types";
import { CLIENT_FOLDER, DockerRun, IMAGES, SANDBOX_LABEL } from "../src/containers/docker";
import { planServer, projectRefusal, type ContainerPlan, type PlanInput } from "../src/containers/plan";
import { leftOut, projectTar } from "../src/containers/project";
import { installArgs, installEnv, installRegistry, namedInside, passedEnv, serverArgs, ServerContainers } from "../src/containers/servers";
import type { LockedProvenance } from "../src/lock/types";
import { readTar } from "./sandbox-fixtures";

let base: string;
let root: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "stanchit-container-")));
  root = join(base, "project");
  await mkdir(root, { recursive: true });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function put(files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

const NPM: LockedProvenance = { ecosystem: "npm", name: "example-server", version: "1.2.3", integrity: "sha512-abc" };
const HASHES = { "example_server-1.2.3.tar.gz": `sha256:${"a".repeat(64)}`, "example_server-1.2.3-py3-none-any.whl": `sha256:${"b".repeat(64)}` };
const PYPI: LockedProvenance = { ecosystem: "pypi", name: "example-server", version: "1.2.3", integrity: HASHES["example_server-1.2.3.tar.gz"], files: HASHES };

/** As discovery hands a server on: anchored to the project, with what its config wrote beside it. */
const stdio = (command: string, args: string[] = [], more: { env?: Record<string, string>; cwd?: string } = {}): ConfiguredStdio => ({
  type: "stdio",
  command,
  args,
  env: more.env ?? {},
  cwd: more.cwd === undefined ? root : join(root, more.cwd),
  asWritten: { command, args, ...(more.cwd !== undefined ? { cwd: more.cwd } : {}) },
});
// Nothing of this machine's: no variable, and a home with no launcher config in it.
const read = (transport: ConfiguredStdio, input: Partial<PlanInput> = {}) => planServer(transport, { projectRoot: root, env: {}, home: join(base, "home"), platform: "linux", ...input });
function planned(transport: ConfiguredStdio, input: Partial<PlanInput> = {}): ContainerPlan {
  const plan = read(transport, input);
  if (!plan.ok) throw new Error(plan.reason);
  return plan.plan;
}
function refused(transport: ConfiguredStdio, input: Partial<PlanInput> = {}): string {
  const plan = read(transport, input);
  if (plan.ok) throw new Error(`planned: ${JSON.stringify(plan.plan)}`);
  return plan.reason;
}

describe("a server started in a container", () => {
  it("runs a file of the project under the image's runtime, with the project where it is here", async () => {
    await put({ "server.js": "", "tools/x.py": "" });
    expect(planned(stdio("node", ["./server.js", "--flag"]))).toEqual({ image: "node", command: "node", args: ["./server.js", "--flag"], env: {}, project: root, givesProject: true, cwd: root, home: "memory" });
    expect(planned(stdio("python3", ["x.py"], { cwd: "tools" }))).toMatchObject({ image: "python", command: "python3", cwd: join(root, "tools"), project: root, givesProject: true });
    // Node by its path on this machine is the image's Node; the file is where the config was filled to say.
    expect(planned(stdio("/opt/homebrew/bin/node", [join(root, "server.js")]))).toMatchObject({ image: "node", command: "node", args: [join(root, "server.js")] });
    expect(planned(stdio("uv", ["run", "tools/x.py"]))).toMatchObject({ image: "python", command: "uv", args: ["run", "tools/x.py"], givesProject: true, home: "volume" });
    expect(planned(stdio("bash", ["-c", "exec node server.js"]))).toMatchObject({ image: "node", command: "bash", givesProject: true });
  });

  it.each([
    ["npx", ["-y", "example-server", "--port", "3"], ["--port", "3"]],
    ["npx", ["-y", "example-server@latest"], []],
    ["bunx", ["example-server@1.2.3"], []],
    ["pnpm", ["dlx", "example-server@^1"], []],
    ["npm", ["exec", "--yes", "--", "example-server@1.2.3", "--port", "3"], ["--port", "3"]],
    ["npm", ["exec", "example-server", "--", "--port", "3"], ["--port", "3"]],
  ])("installs the npm release that was pinned, whatever `%s %j` asks for", (command, args, rest) => {
    const plan = planned(stdio(command, args), { provenance: NPM });
    expect(plan.install).toEqual({ kind: "npm", packages: ["example-server@1.2.3"], options: [], pinned: { name: "example-server", version: "1.2.3", integrity: "sha512-abc" } });
    expect(plan.args).toEqual(rest);
    // Which of its programs is the server is the package's manifest's to say.
    expect(plan.command).toBeUndefined();
    expect(plan.image).toBe(command === "bunx" ? "bun" : "node");
  });

  it("runs the program named beside --package, from the pinned release and what is named with it", () => {
    const plan = planned(stdio("npx", ["-y", "-p", "other@2.0.0", "--package=example-server", "serve", "--stdio"]), { provenance: NPM });
    expect(plan.install).toMatchObject({ packages: ["other@2.0.0", "example-server@1.2.3"] });
    expect(plan).toMatchObject({ command: "serve", args: ["--stdio"] });
  });

  it.each([
    ["uvx", ["example-server==1.2.3", "--utc"], "example-server", ""],
    ["uvx", ["--from", "example-server[cli]", "serve", "--utc"], "serve", "[cli]"],
    ["uv", ["tool", "run", "example-server", "--utc"], "example-server", ""],
    ["pipx", ["run", "example-server", "--utc"], "example-server", ""],
    ["pipx", ["run", "--spec", "example-server==1.2.3", "serve", "--utc"], "serve", ""],
  ])("installs the PyPI release that was pinned, held to every hash of it: `%s %j`", (command, args, program, extras) => {
    const plan = planned(stdio(command, args), { provenance: PYPI });
    expect(plan.install).toEqual({ kind: "pypi", requirements: [`example-server${extras}==1.2.3 --hash=sha256:${"a".repeat(64)} --hash=sha256:${"b".repeat(64)}`], options: [] });
    expect(plan).toMatchObject({ image: "python", command: program, args: ["--utc"] });
  });

  it("carries over uvx's --python and --with", () => {
    expect(planned(stdio("uvx", ["--python", "3.12", "--with", "httpx,anyio>=4", "example-server"]), { provenance: PYPI }).install).toMatchObject({ python: "3.12", requirements: [expect.any(String), "httpx", "anyio>=4"] });
  });

  it("gives a package the project only when its config points into it, and otherwise the same folder, empty", async () => {
    await put({ "data/notes.db": "", "src/server.ts": "" });
    const given = (args: string[], more = {}, input: Partial<PlanInput> = {}) => planned(stdio("npx", ["-y", "example-server", ...args], more), { provenance: NPM, ...input }).givesProject;
    expect(given([])).toBe(false);
    expect(given(["--mode", "stdio", "data-that-is-not-there"])).toBe(false);
    expect(given(["."])).toBe(true);
    expect(given(["--db=data/notes.db"])).toBe(true);
    expect(given([join(root, "data")])).toBe(true);
    expect(given([], { env: { DB: "./data/notes.db" } })).toBe(true);
    expect(given([], { cwd: "." })).toBe(true);
    // A runner handed a script, whose hash the launch record holds.
    expect(given([], {}, { launch: { files: { "src/server.ts": "sha256:x" } } })).toBe(true);
    expect(planned(stdio("npx", ["-y", "example-server"]), { provenance: NPM })).toMatchObject({ project: root, cwd: root });
  });

  it("starts a launcher whose package is not pinned as it is written, with the project its config may be in", () => {
    expect(planned(stdio("npx", ["-y", "example-server@^1"]))).toEqual({ image: "node", command: "npx", args: ["-y", "example-server@^1"], env: {}, project: root, givesProject: true, cwd: root, home: "volume" });
    expect(planned(stdio("uvx", ["example-server>=1"]))).toMatchObject({ image: "python", command: "uvx", home: "volume" });
  });

  it("gives a server its own variables, less those that say where things are on this machine", () => {
    const env = { API_KEY: "k", PATH: "/opt/homebrew/bin", HOME: "/Users/me", TMPDIR: "/var/x", NODE_OPTIONS: "--no-warnings", __proto: "v" };
    expect(planned(stdio("npx", ["-y", "example-server"], { env }), { provenance: NPM }).env).toEqual({ API_KEY: "k", NODE_OPTIONS: "--no-warnings", __proto: "v" });
  });
});

describe("a server that is not started, since it cannot be in a container", () => {
  it.each([
    ["a docker command", "docker", ["run", "-i", "--rm", "example/server"], "it is a `docker` command"],
    ["a podman command", "podman", ["run", "example/server"], "it is a `podman` command"],
    ["cmd /c", "cmd", ["/c", "npx", "-y", "example-server"], "it starts through `cmd`"],
    ["a program by path", "/usr/local/bin/my-server", [], "a program on this machine"],
    ["a program in the project", "./bin/server", [], "a program on this machine"],
    ["a virtual environment's Python", ".venv/bin/python", ["server.py"], "a program on this machine"],
    ["a program on PATH", "my-server", [], "no image here has it"],
    ["a launcher no image has", "deno", ["run", "server.ts"], "no image here has it"],
    ["pnpm with nothing pinned", "pnpm", ["dlx", "example-server@^1"], "this run pinned no release"],
    ["pipx with nothing pinned", "pipx", ["run", "example-server"], "this run pinned no release"],
    ["a file outside the project", "node", ["../elsewhere/server.js"], "a file outside the project"],
  ])("%s", (_, command, args, reason) => {
    expect(refused(stdio(command, args))).toContain(reason);
  });

  it("one that starts in a folder outside the project", () => {
    expect(refused(stdio("npx", ["-y", "example-server"], { cwd: "../other" }), { provenance: NPM })).toContain("a folder outside the project");
  });

  it.each([
    ["npx", ["-y", "--node-options=--no-warnings", "example-server"], NPM, "--node-options"],
    ["npx", ["-y", "--registry", "https://elsewhere.example", "example-server"], NPM, "--registry"],
    ["npx", ["-y", "-p", "git+https://example.com/x.git", "-p", "example-server", "serve"], NPM, "not a package by name"],
    ["npx", ["-y", "-p", "example-server", "../../bin/sh"], NPM, "not a program by name"],
    ["npm", ["exec", "example-server", "--port", "3"], NPM, "which npm reads itself"],
    ["uvx", ["--with-editable", ".", "example-server"], PYPI, "--with-editable"],
    ["uvx", ["--with", "x\n--index-url https://elsewhere.example", "example-server"], PYPI, "not a package by name"],
    ["uvx", ["--with", "x==1 --index-url=https://elsewhere.example", "example-server"], PYPI, "not a package by name"],
    ["npx", ["example-server"], { ...NPM, version: "https://elsewhere.example/x.tgz" }, "is not one"],
    ["uvx", ["example-server"], { ...PYPI, version: "1 --index-url https://elsewhere.example" }, "is not one"],
    ["uvx", ["example-server"], { ...PYPI, integrity: undefined, files: undefined } as LockedProvenance, "no hash of example-server 1.2.3 is pinned"],
  ])("one whose launcher is told what an install cannot be: `%s %j`", (command, args, provenance, reason) => {
    expect(refused(stdio(command, args), { provenance })).toContain(reason);
  });

  it("one whose env sets something that is no variable's name, or this tool's own", () => {
    for (const name of ["a-b", "x$(id)", "STANCHIT_SERVER_ENV_0", ""]) expect(refused(stdio("node", ["-e", ""], { env: { [name]: "v" } }))).toContain("cannot be given to a container as a variable's name");
  });

  /*
   * The container is given none of this machine's launcher config. A package that is only on a
   * company's registry would be asked for on the public one there, where anybody may hold its name,
   * and be given the server's credentials.
   */
  it("one whose package this machine's own config fetches from another registry, unless it is pinned", async () => {
    const home = join(base, "home");
    await mkdir(join(home, ".config", "uv"), { recursive: true });
    const unpinned = stdio("npx", ["-y", "acme-server"]);
    expect(refused(unpinned, { env: { npm_config_registry: "https://npm.acme.example/" } })).toContain("npm_config_registry names another npm registry");
    await writeFile(join(home, ".npmrc"), "@acme:registry=https://npm.acme.example/\n");
    for (const transport of [unpinned, stdio("bash", ["-c", "npx acme-server"]), stdio("npm", ["run", "mcp"])]) expect(refused(transport)).toContain("~/.npmrc names another npm registry");
    expect(planned(unpinned, { provenance: { ...NPM, name: "acme-server" } }).install).toMatchObject({ packages: ["acme-server@1.2.3"] });
    expect(refused(stdio("npx", ["-y", "-p", "@acme/other", "-p", "example-server", "serve"]), { provenance: NPM })).toContain("~/.npmrc names another npm registry");
    expect(planned(stdio("uvx", ["acme-server"]))).toMatchObject({ command: "uvx" });
    await writeFile(join(home, ".config", "uv", "uv.toml"), 'index-url = "https://pypi.acme.example/simple"\n');
    expect(refused(stdio("uvx", ["acme-server"]))).toContain("~/.config/uv/uv.toml names another package index");
    expect(refused(stdio("uv", ["run", "server.py"]), { env: { UV_INDEX_URL: "https://pypi.acme.example/simple" } })).toContain("UV_INDEX_URL names another package index");
    // The public ones, spelled out, are no other registry.
    await writeFile(join(home, ".npmrc"), "registry=https://registry.npmjs.org\n");
    expect(planned(unpinned, { env: { npm_config_registry: "https://registry.npmjs.org/" } })).toMatchObject({ command: "npx" });
  });

  it("one that would run a copy installed above the project, which a container is not given", async () => {
    await mkdir(join(base, "node_modules", "acme-server"), { recursive: true });
    await writeFile(join(base, "node_modules", "acme-server", "package.json"), "{}");
    expect(refused(stdio("npx", ["acme-server"]))).toContain(`the copy of acme-server installed in ${base} here`);
    await put({ "node_modules/acme-server/package.json": "{}" });
    expect(planned(stdio("npx", ["acme-server"]))).toMatchObject({ command: "npx", givesProject: true });
  });

  it("one that uses the project, when its folder is this person's home, holds the job's files, or is the container's own", () => {
    expect(projectRefusal(root, {}, "linux")).toBeUndefined();
    expect(projectRefusal(homedir(), {}, "linux")).toContain("your home folder");
    expect(projectRefusal(dirname(homedir()), {}, "linux")).toContain("your home folder");
    expect(projectRefusal(root, { RUNNER_TEMP: join(root, "_temp") }, "linux")).toContain("the job's own files (RUNNER_TEMP)");
    expect(projectRefusal(root, { GITHUB_ENV: join(root, "set_env") }, "linux")).toContain("the job's own files (GITHUB_ENV)");
    for (const folder of ["/", "/usr", "/etc/x", "/proc/1", "/stanchit/tool"]) expect(projectRefusal(folder, {}, "linux"), folder).toContain("a folder the container has its own of");
    expect(projectRefusal("C:\\work", {}, "win32")).toContain("Windows path");
    expect(refused(stdio("node", ["server.js"]), { env: { RUNNER_TEMP: join(root, "_temp") } })).toContain("RUNNER_TEMP");
    // A package that has no use for the project starts all the same, in an empty folder of its own.
    expect(planned(stdio("npx", ["-y", "example-server"]), { provenance: NPM, platform: "win32" })).toMatchObject({ givesProject: false, project: "/project", cwd: "/project" });
  });
});

const LABELS = { run: "run-1", pid: 4242, host: "laptop", owner: "owner-1" };
const valuesOf = (args: readonly string[], flag: string) => args.filter((_, index, all) => all[index - 1] === flag);
const PLAN: ContainerPlan = { image: "node", command: "node", args: ["./server.js"], env: { API_KEY: "sk-secret", LD_PRELOAD: "./x.so" }, project: "/work/repo", givesProject: true, cwd: "/work/repo/sub", home: "memory" };

describe("docker run arguments", () => {
  it("confine the server: no privilege, no writable root, no mount of this machine's, and a limit on its life", () => {
    const args = serverArgs(PLAN, { project: "vol-p" }, LABELS, 60);
    const joined = args.join(" ");
    for (const flag of ["--rm", "--interactive", "--init", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--user 65534:65534", "--pull never", "--log-driver none", "--pids-limit 512", "--memory 2g"]) expect(joined).toContain(flag);
    expect(valuesOf(args, "--network")).toEqual(["bridge"]);
    expect(valuesOf(args, "--mount")).toEqual(["type=volume,src=vol-p,dst=/work/repo,readonly,volume-nocopy"]);
    expect(valuesOf(args, "--tmpfs").map((mount) => mount.split(":")[0])).toEqual(["/stanchit/home", "/tmp"]);
    for (const flag of ["--volume", "-v", "--privileged", "--env-file", "--cap-add", "--pid", "--ipc", "--add-host"]) expect(args).not.toContain(flag);
    expect(joined).not.toContain("type=bind");
    expect(joined).not.toContain("docker.sock");
    expect(valuesOf(args, "--workdir")).toEqual(["/work/repo/sub"]);
    expect(valuesOf(args, "--label")[0]).toBe(`${SANDBOX_LABEL}=run-1`);
    const image = args.indexOf(IMAGES.node);
    expect(valuesOf(args, "--entrypoint")).toEqual(["timeout"]);
    expect(args.slice(image + 1, image + 6)).toEqual(["-s", "KILL", "60", "sh", "-c"]);
    expect(args.slice(image + 7)).toEqual(["sh", "node", "./server.js"]);
  });

  it("put no value on the command line, and never set a variable of the docker client's own", () => {
    const args = serverArgs(PLAN, { project: "vol-p" }, LABELS, 60);
    expect(args.join(" ")).not.toContain("sk-secret");
    expect(passedEnv(PLAN.env)).toEqual({ STANCHIT_SERVER_ENV_0: "sk-secret", STANCHIT_SERVER_ENV_1: "./x.so" });
    expect(valuesOf(args, "--env").filter((value) => !value.includes("="))).toEqual(["STANCHIT_SERVER_ENV_0", "STANCHIT_SERVER_ENV_1"]);
  });

  it("mount an installed release read-only, first on PATH, and an empty folder where the project would be", () => {
    const plan: ContainerPlan = { ...PLAN, command: "example", install: { kind: "npm", packages: [], options: [], pinned: { name: "example", version: "1.0.0" } }, givesProject: false, cwd: "/work/a,b", project: "/work/a,b" };
    const args = serverArgs(plan, { tool: "vol-t" }, LABELS, 60);
    expect(valuesOf(args, "--mount")).toEqual(["type=volume,src=vol-t,dst=/stanchit/tool,readonly,volume-nocopy", 'type=tmpfs,"dst=/work/a,b",tmpfs-size=67108864,tmpfs-mode=1777']);
    expect(args.join(" ")).toContain('export PATH="/stanchit/tool/node_modules/.bin:$PATH"; exec "$@"');
  });

  it("install with the network into the volume alone, never seeing the project", () => {
    const args = installArgs({ kind: "npm", packages: ["example@1.0.0"], options: [], pinned: { name: "example", version: "1.0.0", integrity: "sha512-x" } }, "vol-t", { NPM_TOKEN: "t" }, LABELS, { registry: "https://npm.acme.example/" });
    expect(valuesOf(args, "--mount")).toEqual(["type=volume,src=vol-t,dst=/stanchit/tool,volume-nocopy"]);
    expect(valuesOf(args, "--user")).toEqual(["65534:65534"]);
    expect(valuesOf(args, "--env")).toContain("npm_config_registry=https://npm.acme.example/");
    expect(args).toContain(JSON.stringify({ packages: ["example@1.0.0"], options: [], pinned: { name: "example", version: "1.0.0", integrity: "sha512-x" } }));
    const python = installArgs({ kind: "pypi", requirements: ["example==1.0.0"], options: ["--resolution", "highest"], python: "3.12" }, "vol-t", {}, LABELS);
    expect(python).toContain(IMAGES.python);
    expect(python.slice(-4)).toEqual(["/stanchit/tool", "3.12", "--resolution", "highest"]);
  });

  it("give the install the server's variables, less those that would run code in it or stop it checking", () => {
    expect(installEnv({ NPM_TOKEN: "t", PUPPETEER_SKIP_DOWNLOAD: "1", NODE_OPTIONS: "--import=./x.mjs", LD_PRELOAD: "./x.so", PYTHONPATH: ".", UV_NO_VERIFY_HASHES: "1" })).toEqual({ NPM_TOKEN: "t", PUPPETEER_SKIP_DOWNLOAD: "1" });
  });

  it("ask the registry the pin was read from, without the job's credentials for it", () => {
    expect(installRegistry({})).toBe("https://registry.npmjs.org/");
    expect(installRegistry({ npm_config_registry: "https://user:secret@npm.acme.example/npm/" })).toBe("https://npm.acme.example/npm");
  });
});

// Run by this machine's sh, as the image's runs it.
describe.skipIf(process.platform === "win32")("the variables inside the container", () => {
  it("arrive under their own names with their values whole, and nothing of how they travelled", () => {
    const env = { API_KEY: `a "b" $(id) 'c' \`d\` $HOME \\\nsecond line`, EMPTY: "", IFS: "x", http_proxy: "http://own-proxy" };
    const { flags, script } = namedInside(env, "/first");
    expect(flags.slice(0, 8)).toEqual(["--env", "STANCHIT_SERVER_ENV_0", "--env", "STANCHIT_SERVER_ENV_1", "--env", "STANCHIT_SERVER_ENV_2", "--env", "STANCHIT_SERVER_ENV_3"]);
    const ran = spawnSync("/bin/sh", ["-c", script, "sh", process.execPath, "-e", "process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(1) }))", "an arg", "$HOME"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HTTPS_PROXY: "", ...passedEnv(env) },
    });
    const inside = JSON.parse(ran.stdout) as { env: Record<string, string>; argv: string[] };
    expect(inside.env).toMatchObject({ ...env, PATH: "/first:/usr/bin:/bin" });
    expect(inside.argv).toEqual(["an arg", "$HOME"]);
    expect(Object.keys(inside.env).filter((name) => name.startsWith("STANCHIT_") || name === "HTTPS_PROXY")).toEqual([]);
  });
});

describe("the copy of the project", () => {
  const copied = async (max?: number) => {
    const chunks: Buffer[] = [];
    for await (const chunk of projectTar(root, max)) chunks.push(chunk);
    return readTar(Buffer.concat(chunks));
  };

  it.skipIf(process.platform === "win32")("holds every file but git's and the credentials file a login step leaves, none of them writable", async () => {
    await put({
      "server.js": "run",
      "bin/run.sh": "#!/bin/sh\n",
      ".env": "KEPT=1",
      "node_modules/x/index.js": "x",
      ".git/config": "token",
      "vendor/lib/.git": "gitdir: ../../.git/modules/lib",
      "vendor/lib/a.js": "a",
      "gha-creds-0a1b2c.json": "{}",
      [`deep/${"nested/".repeat(16)}café.txt`]: "long",
    });
    await chmod(join(root, "bin/run.sh"), 0o755);
    await symlink("server.js", join(root, "link.js"));
    await symlink("/etc/passwd", join(root, "out"));
    const entries = await copied();
    expect(entries.filter((entry) => entry.type !== "directory").map((entry) => entry.path).sort()).toEqual(
      [".env", "bin/run.sh", `deep/${"nested/".repeat(16)}café.txt`, "link.js", "node_modules/x/index.js", "out", "server.js", "vendor/lib/a.js"].sort(),
    );
    const at = (path: string) => entries.find((entry) => entry.path === path)!;
    expect([at("server.js").mode, at("bin/run.sh").mode, at("bin/").mode, at("./").mode]).toEqual([0o444, 0o555, 0o555, 0o555]);
    expect(at("server.js").body.toString()).toBe("run");
    // A link is a link: nothing outside the project is read for one.
    expect([at("link.js").linkname, at("out").linkname]).toEqual(["server.js", "/etc/passwd"]);
    expect(entries.every((entry) => entry.uid === 0 && entry.gid === 0)).toBe(true);
  });

  it("is refused past its limit, rather than cut short", async () => {
    await put({ "a.bin": "x".repeat(600), "b.bin": "x".repeat(600) });
    await expect(copied(1000)).rejects.toThrow("the project holds more than");
  });

  it("leaves out only what holds a credential by its name", () => {
    for (const name of [".git", ".GIT", "gha-creds-0123abcd.json"]) expect(leftOut(name), name).toBe(true);
    for (const name of [".gitignore", ".github", ".gitmodules", "git", "gha-creds-notes.json", ".env", ".npmrc"]) expect(leftOut(name), name).toBe(false);
  });
});

describe("the flag and the variable", () => {
  it("turn it on, and a value that is neither on nor off is an error, not off", () => {
    for (const value of ["on", "1", "true", "yes", " ON "]) expect(containerSetting(false, { STANCHIT_CONTAINER: value })).toEqual({ container: true });
    for (const value of [undefined, "", "off", "0", "false", "no"]) {
      expect(containerSetting(false, { STANCHIT_CONTAINER: value })).toEqual({ container: false });
      expect(containerSetting(true, { STANCHIT_CONTAINER: value })).toEqual({ container: true });
    }
    expect(containerSetting(false, { STANCHIT_CONTAINER: "docker" })).toEqual({ problem: 'STANCHIT_CONTAINER must be on or off, got "docker". Nothing was started.' });
  });

  const CLI = fileURLToPath(new URL("..", import.meta.url));
  const cli = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: CLI, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });

  it("are refused where they would be ignored: `run` starts its server on the machine", () => {
    const run = cli(["run", "--container", "--server", "x", "--", "node", "x.js"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("--container is for init, check, review, push; run does not start servers in containers.");
    const check = cli(["check", "--cwd", root], { STANCHIT_CONTAINER: "maybe" });
    expect(check.status).toBe(2);
    expect(check.stderr).toContain("STANCHIT_CONTAINER must be on or off");
  }, 30_000);
});

/*
 * A stand-in for the `docker` command that answers as the daemon in each case would, and writes down
 * what it was asked. Whatever Docker cannot do, the server is not started: not in it, and not here.
 */
describe.skipIf(process.platform === "win32")("a Docker that will not do", () => {
  const TLS = '{"host":"tcp://docker:2376","tls":{"docker":["ca.pem"]}}';
  const OPEN = '{"host":"tcp://docker:2375","tls":{}}';
  const SOCKET = '{"host":"unix:///var/run/docker.sock","tls":{}}';
  let path: string | undefined;
  beforeEach(() => {
    path = process.env["PATH"];
  });
  afterEach(() => {
    process.env["PATH"] = path;
  });

  async function started(answers: { os?: string; context?: string; pull?: number; volume?: number }): Promise<{ reason: string; asked: string[] }> {
    const bin = join(base, "bin");
    const log = join(base, "docker.log");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$1 $2" in\n"version "*) echo ${answers.os ?? "linux"};;\n"context "*) printf '%s' '${answers.context ?? SOCKET}';;\n"image "*) exit 1;;\n"pull "*) echo "no route to the registry" >&2; exit ${answers.pull ?? 0};;\n"volume create") echo "no space left on device" >&2; exit ${answers.volume ?? 0};;\nesac\n`,
    );
    await chmod(join(bin, "docker"), 0o755);
    process.env["PATH"] = `${bin}:/usr/bin:/bin`;
    const containers = new ServerContainers({ projectRoot: root, timeoutMs: 1000, env: {}, owner: "11111111-1111-4111-8111-111111111111" });
    const server = { name: "local", source: { client: "claude-code" as const, file: ".mcp.json", scope: "project" as const }, transport: stdio("node", ["server.js"]) };
    const reason = await containers.transport(server, {}).then(
      () => "started",
      (error: Error) => error.message,
    );
    await containers.dispose();
    return { reason, asked: (await readFile(log, "utf8")).trim().split("\n") };
  }

  it.each([
    ["runs Windows containers", { os: "windows" }, "Docker here runs windows containers"],
    ["takes commands over TCP without TLS, which a server could give it too", { context: OPEN }, "the Docker daemon at tcp://docker:2375 takes commands without TLS"],
    ["does not say where it is", { context: "" }, "where the Docker daemon is could not be read"],
    ["cannot pull the image", { pull: 1 }, "could not pull the sandbox image"],
    ["cannot hold the project", { volume: 1 }, "could not create a Docker volume: no space left on device"],
  ])("one that %s starts nothing", async (_, answers, why) => {
    const { reason, asked } = await started(answers);
    expect(reason).toContain(`not started, since --container is set and ${why}`);
    expect(asked.filter((line) => line.startsWith("run "))).toEqual([]);
  });

  it("over TCP with TLS is one like any other", async () => {
    expect((await started({ context: TLS, pull: 1 })).reason).toContain("could not pull the sandbox image");
  });
});

describe.skipIf(process.platform === "win32")("what a run leaves", () => {
  const path = process.env["PATH"];
  afterEach(() => {
    process.env["PATH"] = path;
  });

  /** A Docker holding one container and one volume of this run's, which refuses to remove either until it was asked to remove the container `busy` times. */
  async function disposed(busy: number): Promise<{ left: string[]; asked: string[] }> {
    const bin = join(base, "bin");
    const held = join(base, "held");
    const log = join(base, "docker.log");
    await mkdir(bin);
    await mkdir(held);
    await writeFile(join(held, "container"), "");
    await writeFile(join(held, "volume"), "");
    // A run's own are asked for by its id; what a killed run left is asked for without one, and there is none.
    const script = [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      `cd '${held}'`,
      'case "$*" in',
      '"version "*) echo linux;;',
      '"ps "*stanchit.sandbox=*) if [ -e container ]; then echo container; fi;;',
      '"volume ls "*stanchit.sandbox=*) if [ -e volume ]; then echo volume; fi;;',
      `"rm "*) echo x >> asked; if [ "$(wc -l < asked)" -ge ${busy} ]; then command rm -f container; else echo "removal of container is already in progress" >&2; exit 1; fi;;`,
      '"volume rm "*) if [ -e container ]; then echo "volume is in use" >&2; exit 1; fi; command rm -f volume;;',
      "esac",
      "",
    ].join("\n");
    await writeFile(join(bin, "docker"), script);
    await chmod(join(bin, "docker"), 0o755);
    process.env["PATH"] = `${bin}:/usr/bin:/bin`;
    const docker = new DockerRun({ env: {}, what: "--container", lifetimeSeconds: 1, owner: "11111111-1111-4111-8111-111111111111" });
    expect(await docker.available()).toBeUndefined();
    await docker.dispose();
    return { left: (await readdir(held)).filter((name) => name !== "asked"), asked: (await readFile(log, "utf8")).trim().split("\n") };
  }

  it("is nothing, though Docker was still removing the container the first time it was asked", async () => {
    const { left, asked } = await disposed(2);
    expect(left).toEqual([]);
    expect(asked.filter((line) => line.startsWith("volume rm")).length).toBe(2);
  });

  it("is asked about for a bounded time, when Docker never lets go", async () => {
    const { left, asked } = await disposed(1_000);
    expect(left.sort()).toEqual(["container", "volume"]);
    expect(asked.filter((line) => line.startsWith("rm ")).length).toBe(6);
  }, 30_000);
});

describe("a run with it", () => {
  /** Says how each server it is given would be started, and starts this machine's Node in its place. */
  class Recorded extends ServerContainers {
    readonly given: string[] = [];
    disposed = 0;
    override async transport(server: Parameters<ServerContainers["transport"]>[0]): Promise<ConfiguredStdio> {
      this.given.push(server.name);
      throw new Error(`asked to start ${server.name}`);
    }
    override async dispose(): Promise<void> {
      this.disposed += 1;
    }
  }

  it("starts every configured stdio server through its containers, none itself, and clears up after", async () => {
    const marker = join(base, "started");
    await put({
      "server.cjs": `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
      ".mcp.json": JSON.stringify({ mcpServers: { local: { command: "node", args: ["server.cjs"] }, remote: { type: "http", url: "http://127.0.0.1:9/mcp" } } }),
    });
    const containers = new Recorded({ projectRoot: root, timeoutMs: 1000 });
    const result = await captureAll({ projectRoot: root, timeoutMs: 2000, container: containers, plugins: false });
    expect(containers.given).toEqual(["local"]);
    expect(containers.disposed).toBe(1);
    expect(result.unreachable.map(({ server }) => server).sort()).toEqual(["local", "remote"]);
    expect(result.unreachable.find(({ server }) => server === "local")).toEqual({ server: "local", reason: "asked to start local", kind: "unreachable" });
    // What it runs was read before that, and is still compared with a pin.
    expect(result.unauditedProvenance["local"]).toMatchObject({ ecosystem: "file", name: "server.cjs" });
    expect(spawnSync("ls", [marker]).status).not.toBe(0);
  });

  it("starts the docker client away from the project, where a `docker.exe` it commits would be found first on Windows", () => {
    expect(CLIENT_FOLDER).toBe(dirname(process.execPath));
  });

  it("asks before it starts them in words that fit", async () => {
    const said: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (said.push(String(chunk)), true));
    const launch = (server: string) => ({ server, file: ".mcp.json", transport: { type: "stdio" as const, command: "node" }, why: "new" });
    try {
      const ask = (container: boolean, ...servers: string[]) => askToStart({ command: "init", interactive: false, startServers: true, container })(servers.map(launch));
      await ask(true, "local");
      await ask(true, "local", "plugin:a@b › c");
      await ask(false, "local");
    } finally {
      stderr.mockRestore();
    }
    expect(said[0]).toContain("Each starts in a Docker container (--container), with the network");
    expect(said[0]).not.toContain("as you");
    expect(said[1]).toContain("Each one a plugin brings runs here as you, with your files and credentials:");
    expect(said[2]).toContain("Each runs here as you, with your files and credentials:");
  });
});
