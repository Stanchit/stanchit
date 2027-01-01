# CI integrations

Packaged ways to run `stanchit check` in each CI, beside the GitHub Action at the repository's
root (`action.yml`, on the GitHub Marketplace). Each runs an exact release, and each needs
**stanchit 0.19.0 or later**, the first release with `--junit` and `--code-quality`.

## Nothing in the checkout chooses the auditor

`npx stanchit@<version>` in the checkout runs a copy of stanchit the pull request commits to
`node_modules`, and fetches from whatever registry the pull request's `.npmrc` names. So none of
these use it. Each installs stanchit as the GitHub Action does:

- into a fresh directory outside the checkout;
- from `registry.npmjs.org`, named on the command line, with npm's user config replaced by an empty
  file, so no `.npmrc` has a say;
- with a private cache and no install scripts;
- then checks that what it installed reports the version it asked for, and runs that by its path.

The Bitbucket pipe does this when its image is built, so the pipe fetches nothing at run time and
a pipe tag is one release. The GitLab component checks `version` against `x.y.z` when it is
included; the others refuse anything else before installing. stanchit's own dependencies are
bundled into the package, so each of these installs the tree its release was tested with.

The GitLab component and the CircleCI orb hand `version` and `args` to their script as variables,
never written into it, since both platforms fill parameters in as text before the shell reads the
script. `args` is split on spaces with globbing off, and each argument may hold only letters,
digits and `_ . / : = @ , + -`. Their default images are pinned by digest; pin yours the same way
if you pass another. The Bitbucket pipe runs as the image's `node` user (uid 1000), not root: with
`JUNIT: "true"` it needs a `test-results` folder in the clone it can write, so create one first
(`mkdir -p test-results && chmod 777 test-results`) where the clone is root's.

The Azure task also drops what the agent hands every task (`SECRET_*`, `ENDPOINT_AUTH_*`, which
holds the pipeline's access token, `SECUREFILE_TICKET_*`, `VSTS_TASKVARIABLE_*` and `INPUT_*`) from
the environment of stanchit and the servers it starts, since a stdio server can read its parent
process's environment. It runs node and npm directly, with no shell.

A token for `--comment` is still in the process that starts the pull request's servers. On pull
requests from forks, post with `stanchit comment --report` from a separate job on a fresh
runner. A later step in the same job is not separate: a server can leave a process running, or
change what the next step runs through files the CI reads between steps (see the main README and
SECURITY.md).

None of them is published yet: each is to be run on its real CI first, which needs an account there
(see [Publishing](#publishing-needs-an-account-on-each-platform)).

| Folder | What it is | Shows findings in | To be published as |
|---|---|---|---|
| `gitlab/` | CI/CD component (`templates/check.yml`) | The merge request's Code Quality widget, and test summary with `junit: true` | A GitLab project in the CI/CD Catalog |
| `circleci/` | Orb (`orb.yml`, unpacked) | The job's Tests tab | `stanchit/stanchit` in the orb registry |
| `bitbucket/` | Pipe (`pipe.yml`, `Dockerfile`, `pipe.sh`) | The Tests tab with `JUNIT: "true"` | A Docker image, `stanchit/stanchit-pipe` |
| `azure/` | Pipelines task in a Marketplace extension | The run's Tests tab, and a failed step on drift | A Visual Studio Marketplace extension |
| `buildkite/` | Plugin (`plugin.yml`, `hooks/command`) | An annotation on the build; a JUnit artifact with `junit: true` | Its own repository, `stanchit-buildkite-plugin` |

## What was checked here

- Both shell scripts, and the shell the GitLab component and the orb run, pass shellcheck. Every
  YAML file parses, both JSON files parse, and `index.js` passes `node --check`.
- Each was run against a project whose `mcp.lock` pins a server's surface while its config now
  asks for a drifted one. The checkout was hostile: a planted `node_modules/stanchit`, which
  records that it ran, a `.npmrc` and a user `.npmrc` naming a dead registry, and secrets in the
  environment under the names the Azure agent uses. stanchit came from a stand-in registry
  serving this branch's build, with the scripts' registry address swapped for it. Each exited 1,
  never ran the planted copy, and put its report where its platform reads it:
  - GitLab: `gl-code-quality.json`, and `stanchit-junit.xml` with `junit: true`;
  - CircleCI: the step failed with check's code, leaving the JUnit report for
    `store_test_results`, which runs after a failed step;
  - Buildkite: the artifact uploaded and the build annotated as an error;
  - Azure: `##vso[results.publish type=JUnit;...]` and `task.complete result=Failed`. A server
    reading its parent's environment saw none of the secrets; with the previous task, it saw every one;
  - Bitbucket: the image built against the same registry, and run with the checkout copied in. A
    `VERSION` other than the image's exits 2 and names the tag to use.
- `node integrations/smoke/run.mjs` runs what each integration runs, with the release it names
  installed from npm, on a clean project and on one whose server gained a tool, and fails unless the
  first passes and the second exits 1 naming the tool. CI runs it, with Buildkite's own plugin linter
  and a build of the Azure extension.
- **Not yet run on the platforms themselves.** What only a platform does is unproven until then:
  including the component, resolving the orb, storing test results, drawing the annotation. Each has a
  pipeline for that first run, in `smoke/pipelines/`.

## Publishing (needs an account on each platform)

`node integrations/pack.mjs <folder>` lays each one out as its platform publishes it: the integration,
its listing page, the licence, the smoke projects, and the first-run pipeline where the platform looks
for it. It refuses when the files do not all name one release. For each: publish it privately or as a
development version, run the pipeline once, look at where the findings land, then publish the release.

- **GitLab:** make a project named `stanchit`, push `gitlab/` to it and let its pipeline pass. Turn on
  Settings, General, CI/CD Catalog project, then tag `0.39.0`, which releases it.
- **CircleCI:** `circleci namespace create stanchit`, `circleci orb create stanchit/stanchit`, then
  `circleci orb publish orb.yml stanchit/stanchit@dev:first`. Push `circleci/` to a project CircleCI
  builds: `clean passes` has to pass, and `drifted fails` to fail with the new tool in its Tests tab.
  Then `circleci orb publish orb.yml stanchit/stanchit@0.39.0`.
- **Bitbucket:** `docker build --build-arg VERSION=0.39.0 -t stanchit/stanchit-pipe:0.39.0 .` in
  `bitbucket/`, then push it to Docker Hub and push the folder to a repository with Pipelines on.
  Pipelines use it as `pipe: docker://stanchit/stanchit-pipe:0.39.0`. The base image is pinned by
  digest, and Dependabot proposes new ones.
- **Azure Pipelines:** make a Marketplace publisher `stanchit`, then in `azure/`, `npx tfx-cli extension
  publish --manifest-globs vss-extension.json --share-with <organization>`, which only that organization
  sees. Install it there, run the pipeline, then make it public in the Marketplace.
- **Buildkite:** push `buildkite/` as the root of a repository named `stanchit-buildkite-plugin`, run
  its pipeline, then tag `v0.39.0`. Pipelines use it as `Stanchit/stanchit#v0.39.0`.
