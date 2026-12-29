// Lays out each integration as the repository, image or extension its platform publishes from, with its
// licence, its first-run pipeline and the two smoke projects, so that publishing one is a push or one
// command and nothing is put together by hand.
//
//   node integrations/pack.mjs <folder> [platform...]
//
// Writes <folder>/<platform>, which must not be there already. Refuses to pack integrations that do not
// all name one stanchit release: a listing that says one version and runs another is worse than none.
import { cp, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);

/** Where each platform looks for its pipeline, and what to run once the folder is written. */
const PLATFORMS = {
  gitlab: { pipeline: ["gitlab-ci.yml", ".gitlab-ci.yml"], next: "push it to a GitLab project named stanchit, turn on CI/CD Catalog in its settings, then tag the release" },
  circleci: { pipeline: ["circleci.yml", ".circleci/config.yml"], next: "circleci orb publish orb.yml stanchit/stanchit@dev:first, run the pipeline, then publish the release" },
  bitbucket: { pipeline: ["bitbucket-pipelines.yml", "bitbucket-pipelines.yml"], next: "docker build and push the image, then run the pipeline" },
  azure: { pipeline: ["azure-pipelines.yml", "azure-pipelines.yml"], next: "npx tfx-cli extension publish --manifest-globs vss-extension.json --share-with <organization>, run the pipeline there, then publish it public" },
  buildkite: { pipeline: ["buildkite.yml", ".buildkite/pipeline.yml"], next: "push it as the repository stanchit-buildkite-plugin, run the pipeline, then tag it" },
};

/** Every release number the integrations name, by the file that names it. */
export async function versionsNamed() {
  // The Azure task writes its version in three numbers, which no pattern below reads.
  const { version: task } = JSON.parse(await readFile(join(HERE, "azure", "task", "task.json"), "utf8"));
  const named = [{ file: join("azure", "task", "task.json"), version: `${task.Major}.${task.Minor}.${task.Patch}` }];
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(?:ya?ml|json|md|js|sh)$|Dockerfile$|command$/.test(entry.name) && !path.includes(join("smoke", "fixtures"))) {
        const text = await readFile(path, "utf8");
        // The patterns a release is written in here; a Node or npm version is not one of them.
        for (const match of text.matchAll(/(?:stanchit(?:-pipe|\/stanchit|\/check)?[@:#]v?|VERSION[=:-]+|version(?:"?:|: |",) *"?|default(?:Value"|): "|`v?|tagged `|publish .*@)(\d+\.\d+\.\d+)(?![\d.@])/g)) named.push({ file: path.slice(HERE.length + 1), version: match[1] });
      }
    }
  };
  await walk(HERE);
  return named;
}

export async function pack(out, platforms = Object.keys(PLATFORMS)) {
  const named = await versionsNamed();
  const manifest = JSON.parse(await readFile(join(HERE, "azure", "vss-extension.json"), "utf8"));
  const wrong = named.filter(({ version, file }) => version !== manifest.version && !(file === "README.md" && version === "0.19.0"));
  if (wrong.length > 0) throw new Error(`the integrations name more than one stanchit release: ${wrong.map(({ file, version }) => `${file} says ${version}`).join(", ")}; the Azure manifest says ${manifest.version}`);
  const written = [];
  for (const platform of platforms) {
    const known = PLATFORMS[platform];
    if (known === undefined) throw new Error(`no integration is called ${platform}; there are ${Object.keys(PLATFORMS).join(", ")}`);
    const folder = join(resolve(out), platform);
    if (await stat(folder).then(() => true, () => false)) throw new Error(`${folder} is there already; pack into an empty folder`);
    await mkdir(folder, { recursive: true });
    await cp(join(HERE, platform), folder, { recursive: true });
    for (const file of ["LICENSE", "NOTICE"]) await cp(join(ROOT, file), join(folder, file));
    for (const project of ["clean", "drifted"]) await cp(join(HERE, "smoke", "fixtures", project), join(folder, "smoke", project), { recursive: true });
    const [from, to] = known.pipeline;
    await mkdir(dirname(join(folder, to)), { recursive: true });
    await cp(join(HERE, "smoke", "pipelines", from), join(folder, to));
    written.push({ platform, folder, next: known.next });
  }
  return written;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, ...platforms] = process.argv.slice(2);
  if (out === undefined) {
    console.error("usage: node integrations/pack.mjs <folder> [platform...]");
    process.exit(2);
  }
  try {
    for (const { platform, folder, next } of await pack(out, platforms.length > 0 ? platforms : undefined)) console.log(`${platform.padEnd(10)} ${folder}\n           next: ${next}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
