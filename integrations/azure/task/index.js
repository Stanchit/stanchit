// The Azure Pipelines task: installs stanchit, runs check, publishes the findings as test
// results, and fails the step on drift. No task library: inputs arrive as INPUT_* variables, and
// results are reported with logging commands.
//
// The agent hands every Node task its secret variables (SECRET_*), the pipeline's access token
// and service connections (ENDPOINT_AUTH_*), secure-file tickets and task variables, and check
// starts every stdio server the pull request configures. Those servers get this task's
// environment without any of them.
//
// stanchit is installed outside the checkout, from registry.npmjs.org, with npm's user config
// replaced by an empty file and no install scripts, as the GitHub Action does, and is started by
// node with no shell. `npx stanchit` in the checkout would run a copy the pull request commits
// to node_modules, or fetch one from a registry its .npmrc names.
"use strict";
const { spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

const input = (name, fallback) => {
  const value = process.env[`INPUT_${name.toUpperCase()}`];
  return value === undefined || value === "" ? fallback : value;
};
const version = input("version", "0.35.0");
const args = input("args", "").split(/\s+/).filter(Boolean);
const junit = input("junit", "true").toLowerCase() === "true";

const fail = (message) => {
  console.log(`##vso[task.complete result=Failed;]${message}`);
  process.exit(2);
};
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`version must be an exact release, got ${JSON.stringify(version)}`);

const HANDED_TO_TASKS = /^(SECRET_|ENDPOINT_AUTH_|SECUREFILE_TICKET_|VSTS_TASKVARIABLE_|INPUT_)/i;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HANDED_TO_TASKS.test(name)));

const tool = mkdtempSync(join(process.env.AGENT_TEMPDIRECTORY || tmpdir(), "stanchit-"));
writeFileSync(join(tool, "npmrc"), "");

// The node on PATH (Node 22, from the image or a NodeTool step), not the agent's own, which runs
// this file. npm is run as node and npm's script, so Windows needs no shell for npm.cmd.
const located = spawnSync("node", ["-p", "process.execPath"], { cwd: tool, env, encoding: "utf8" });
const node = located.status === 0 ? located.stdout.trim() : "";
if (!node) fail("could not find node on PATH; add a NodeTool@0 step with versionSpec 22.x before this one");
const npmScript = [
  join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
  join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].find((file) => existsSync(file));
if (!npmScript && process.platform === "win32") fail(`could not find npm beside ${node}`);
const [npm, npmPrefix] = npmScript ? [node, [npmScript]] : ["npm", []];

const install = spawnSync(
  npm,
  [
    ...npmPrefix,
    "install",
    `stanchit@${version}`,
    "--prefix",
    tool,
    "--registry=https://registry.npmjs.org/",
    `--userconfig=${join(tool, "npmrc")}`,
    `--cache=${join(tool, "cache")}`,
    "--no-save",
    "--no-package-lock",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-update-notifier",
  ],
  { cwd: tool, env, stdio: ["ignore", "inherit", "inherit"] },
);
if (install.status !== 0) fail(`could not install stanchit@${version} from registry.npmjs.org`);

// What was installed, read back from its own manifest.
let cli;
try {
  const root = join(tool, "node_modules", "stanchit");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin && manifest.bin.stanchit;
  if (manifest.name === "stanchit" && manifest.version === version && typeof bin === "string") cli = join(root, bin);
} catch {
  // Reported below.
}
if (!cli) fail(`the installed package is not stanchit@${version}`);

const run = spawnSync(node, [cli, "check", ...(junit ? ["--junit"] : []), ...args], {
  encoding: "utf8",
  env,
  maxBuffer: 64 * 1024 * 1024,
  stdio: ["ignore", junit ? "pipe" : "inherit", "inherit"],
});
if (junit && typeof run.stdout === "string") {
  const file = join(process.env.AGENT_TEMPDIRECTORY || process.cwd(), "stanchit.xml");
  writeFileSync(file, run.stdout);
  console.log(`##vso[results.publish type=JUnit;mergeResults=false;resultFiles=${file};testRunTitle=stanchit check;]`);
}
const code = run.status ?? 2;
if (code !== 0) console.log(`##vso[task.complete result=Failed;]stanchit check exited ${code}: ${code === 1 ? "an MCP server changed since mcp.lock was approved" : "the audit could not be completed"}`);
process.exit(code);
