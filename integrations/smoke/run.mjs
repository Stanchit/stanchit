// Runs what each integration runs, on the clean project and on the drifted one, with the release it
// names installed from npm: the nearest thing to its real CI that needs no account there.
//
//   node integrations/smoke/run.mjs [platform...]
//
// GitLab's and CircleCI's scripts, Buildkite's hook and Azure's task run in bash or node on this
// machine, and Bitbucket's image is built and run with Docker. What only the platform does (including
// the component, storing test results, drawing the annotation) is what `pipelines/` is for. Exits 1
// when one does not pass the clean project with 0 and fail the drifted one with 1, naming the new tool.
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS = dirname(HERE);
// `yaml` is the CLI's own development dependency; nothing is installed for this.
const { parse, parseAllDocuments } = createRequire(join(INTEGRATIONS, "..", "packages", "cli", "package.json"))("yaml");
const VERSION = JSON.parse(await readFile(join(INTEGRATIONS, "azure", "vss-extension.json"), "utf8")).version;
const PROJECTS = { clean: 0, drifted: 1 };
const FOUND = "delete_notes";

const base = await realpath(await mkdtemp(join(tmpdir(), "stanchit-smoke-")));

/** A command's exit code and everything it printed. Never throws: a failure is what half of these are for. */
const run = (command, args, options) =>
  new Promise((done) => {
    const child = execFile(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 90_000, ...options }, (error, stdout, stderr) =>
      done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 2, output: `${stdout}${stderr}` }),
    );
    // Closed, as a CI's is: left open, anything that reads it waits for good.
    child.stdin.end();
  });

/** A checkout of one project, for one platform, and an environment holding nothing of this machine's. */
async function checkout(platform, project, env = {}) {
  const folder = join(base, `${platform}-${project}`);
  await cp(join(HERE, "fixtures", project), folder, { recursive: true });
  const home = join(base, `${platform}-${project}-home`);
  await mkdir(home, { recursive: true });
  return { cwd: folder, env: { PATH: [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter), HOME: home, TMPDIR: home, CI: "true", ...env } };
}

/** What the run left in its checkout and home, where a platform would read its findings. */
async function reports(...files) {
  return (await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")))).join("\n");
}

const bash = async (platform, project, script, env) => {
  const at = await checkout(platform, project, env);
  await writeFile(join(at.env.HOME, "script.sh"), script.replaceAll("/tmp/stanchit-results", join(at.env.HOME, "results")));
  return { at, ...(await run("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(at.env.HOME, "script.sh")], at)) };
};

const PLATFORMS = {
  async gitlab(project) {
    const job = parseAllDocuments(await readFile(join(INTEGRATIONS, "gitlab", "templates", "check.yml"), "utf8"))[1].toJS()["stanchit-check"];
    const { at, code } = await bash("gitlab", project, job.script.join("\n").replaceAll("$[[ inputs.junit ]]", "true"), { STANCHIT_VERSION: VERSION, STANCHIT_ARGS: "--no-advisories" });
    return { code, shown: await reports(join(at.cwd, "gl-code-quality.json")) };
  },
  async circleci(project) {
    const step = parse(await readFile(join(INTEGRATIONS, "circleci", "orb.yml"), "utf8")).commands.check.steps.find((entry) => entry.run !== undefined).run;
    const { at, code } = await bash("circleci", project, step.command, { STANCHIT_VERSION: VERSION, STANCHIT_ARGS: "--no-advisories" });
    return { code, shown: await reports(join(at.env.HOME, "results", "stanchit.xml")) };
  },
  async buildkite(project) {
    const at = await checkout("buildkite", project, { BUILDKITE_PLUGIN_STANCHIT_ARGS: "--no-advisories" });
    // The agent's own command, as far as the hook uses it: what it is given to annotate the build with.
    const bin = join(at.env.HOME, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "buildkite-agent"), `#!/bin/bash\n{ echo "$*"; if [ ! -t 0 ]; then cat; fi; } >> "$HOME/agent.log"\n`);
    await chmod(join(bin, "buildkite-agent"), 0o755);
    at.env.PATH = `${bin}${delimiter}${at.env.PATH}`;
    const { code, output } = await run("bash", [join(INTEGRATIONS, "buildkite", "hooks", "command")], at);
    // The annotation says that something changed, and the step's log says what: both, or neither.
    const annotated = (await reports(join(at.env.HOME, "agent.log"))).includes("An MCP server changed");
    return { code: annotated === (code === 1) ? code : 2, shown: output };
  },
  async azure(project) {
    const at = await checkout("azure", project, { INPUT_VERSION: VERSION, INPUT_ARGS: "--no-advisories", INPUT_JUNIT: "true" });
    const { code, output } = await run(process.execPath, [join(INTEGRATIONS, "azure", "task", "index.js")], at);
    const published = /##vso\[results\.publish [^\]]*resultFiles=([^;\]]+)/.exec(output)?.[1];
    return { code, shown: published === undefined ? "" : await reports(published) };
  },
  async bitbucket(project) {
    const tag = `stanchit-smoke-pipe:${VERSION}`;
    const built = await run("docker", ["build", "--quiet", "--build-arg", `VERSION=${VERSION}`, "--tag", tag, join(INTEGRATIONS, "bitbucket")]);
    if (built.code !== 0) return { code: 2, shown: built.output };
    const { code, output } = await run("docker", ["run", "--rm", "--volume", `${join(HERE, "fixtures", project)}:/clone:ro`, "--env", "BITBUCKET_CLONE_DIR=/clone", "--env", "ARGS=--no-advisories", tag]);
    return { code, shown: output };
  },
};

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !(name in PLATFORMS));
if (unknown.length > 0) {
  console.error(`no integration is called ${unknown.join(", ")}; there are ${Object.keys(PLATFORMS).join(", ")}`);
  process.exit(2);
}
try {
  const results = await Promise.all(
    (wanted.length > 0 ? wanted : Object.keys(PLATFORMS)).map(async (name) => {
      const problems = [];
      for (const [project, code] of Object.entries(PROJECTS)) {
        const ran = await PLATFORMS[name](project);
        if (ran.code !== code) problems.push(`the ${project} project exited ${ran.code}, not ${code}: ${ran.shown.trim().split("\n").at(-1) ?? ""}`);
        else if (ran.shown.includes(FOUND) !== (project === "drifted")) problems.push(`the ${project} project's findings ${project === "drifted" ? "do not name" : "name"} ${FOUND}`);
      }
      return { name, problems };
    }),
  );
  for (const { name, problems } of results) {
    console.log(`${problems.length === 0 ? "✓" : "✗"}  ${name.padEnd(10)} ${problems.length === 0 ? `stanchit ${VERSION}: passes clean, fails drifted and names the new tool` : ""}`);
    for (const problem of problems) console.log(`     ✗ ${problem}`);
  }
  process.exitCode = results.some(({ problems }) => problems.length > 0) ? 1 : 0;
} finally {
  await rm(base, { recursive: true, force: true });
}
