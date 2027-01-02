# Security policy

## Reporting a vulnerability

Report privately through GitHub: **Security → Report a vulnerability** on this repository.
That opens a draft advisory only the maintainers can see. Please do not open a public issue
for a vulnerability first.

Include what you did, what happened, and what you expected. A lockfile, a config and a server
that reproduces it is worth more than a description.

Expect an acknowledgement within a week. If a report is valid, the fix and the advisory go out
together, and you are credited unless you ask otherwise.

## What counts as a vulnerability here

`stanchit` exists to answer one question, *did the capability surface I approved change?*, so the security bugs that matter most are the ones that make it answer "no" when the truth is
"yes":

- **A missed change.** Any edit to a server's declared surface that `check` reports as clean,
  or, for a stdio server whose artifact was established, a different artifact running behind it.
  The same holds for a file in a pinned plugin, and for the surface of a server a plugin brings.
  Treat a false clean as the highest-severity class in this project.
- **Credential material reaching the lock.** `mcp.lock` is committed. Environment values,
  headers, query strings and OAuth tokens are supposed to be reduced to names before they are
  written, and a credential a config writes literally, in `command`, `args` or `cwd`, in an
  environment value `launch` records, or in a URL's path or userinfo, is supposed to be replaced,
  and so is one in a plugin's source as `unaudited` records it; a path that lands a value in the file is a vulnerability, not a
  formatting bug. So is one that lands it in the reading `push` sends, which is the same data.
- **A private package's name reaching OSV.dev.** `check` and `review` send a package's name and
  version to `api.osv.dev` only for a release that run read from the public registry, or for an
  unscoped npm name read from a mirror (the README's "Known advisories for the pinned release" has
  the rule). A way
  to make either send another name, or anything about the project besides the name and version,
  is in scope, and so is a lookup that did not finish failing the check or reading as "none known".
- **Weak handling of stored tokens.** `stanchit login` writes to the user's config directory
  owner-only. Anything that widens that, or leaks a token into output or logs, is in scope.
- **The CI identity tokens.** `push` sends the job's OpenID Connect token so the control plane can
  verify which build sent a reading and, on GitHub Actions, Buildkite and CircleCI, a second one
  minted for the sha256 of the reading it sends. For the life of the job they are credentials: anything that writes them
  to output, logs or the lock, or sends them anywhere but the control plane they were asked for,
  is in scope, and so is any way to make a reading token vouch for bytes other than the ones sent.
- **A server affecting the machine that audits it,** beyond being audited. The crawl runs
  registry packages in a container with no host mounts, no host environment, no privileges, a
  read-only root and no network, after fetching them in another that runs none of their code and
  reaches only the registry; an escape from that, a way for a package's code to run while it has
  the network, or a way for its fetch to reach another host, is in scope, as is any way a hostile server's responses
  can reach a shell, a file path, or the audit process itself.
- **A plugin running, or reaching where it should not.** A plugin's files are fetched and hashed,
  never run on the machine: a git source is read from a scratch repository with no checkout, so no
  hook, filter or submodule runs, and a `command` source is never run. A plugin's download, and the address of a
  server a plugin brings, are refused at a loopback, link-local or cloud-metadata address, as
  written or as resolved, and so are the lookups that read an image's digest; a git source, whose
  name git resolves itself, as written, in any spelling git, curl or ssh reads as such an address,
  and by a metadata service's name, with no redirect followed, and not at all when its host could
  read differently to git than to the check. `check` starts a plugin's server only when the lock pins it, or agrees
  to leave it unaudited as it is reached, and the plugin files that define it hash as the lock's
  pin, and never one that runs the plugin's own code. `init` and `review` start a server that runs
  the plugin's own code only in a Docker container, only with a person at a terminal and `CI`
  unset: no network, a read-only root, the plugin read-only in a volume written from bytes checked
  against the pin, no bind mount, none of the machine's environment, no privileges, and a time
  limit inside the container. A way around any
  of these is in scope: plugin code that runs outside that container, reaches the network or the
  machine's files or variables from it, outlives it, or is started by `check` or with `CI` set.
- **A server reaching out of `--container`.** With it, `check`, `push`, `init` and `review` start every
  stdio server a config names in a Docker container: a non-root user with no capabilities and
  `no-new-privileges`, a read-only root, no bind mount, no Docker socket, no variable but the ones
  its own config entry names, the project copied read-only without any `.git`, and only to a server
  that has a use for it, and a time limit inside the container. In scope: a configured server started on
  the machine while the flag is set, for any reason, Docker's absence included; one that reads
  another variable of the job, the job's credentials in `.git/config`, a file outside the project, or
  a file of the project it was not given; one that writes to the machine, changes what the `docker`
  client does there, or outlives its container; one whose installed release is not the one the pin
  describes, when there is a pin; and a lock entry that differs from the one written without the
  flag because of the container. What the mode leaves open is under "What does not count".
- **`init` or `review` starting a server it has not shown and been allowed to start.** Both start
  the stdio servers a config names, to read them. One that `mcp.lock` does not pin as it starts now
  (its command, arguments, environment names, folder, launch record, or the release or file it
  runs), whether a pull request or a plugin's update brought it, is listed and asked about first,
  and with no terminal nothing starts unless `--start-servers` is given. A way to make either start
  such a server without that, or to start anything before `review` has checked for a terminal, is
  in scope.
- **A generated policy that allows more than the lock approves.** Any server that a file from
  `policy export` lets a client start, or any plugin marketplace it lets a client install from,
  but that `mcp.lock` does not approve (an entry that turns into a wildcard, or a command that
  joins into another), is in scope. So is `policy check` reporting a match when the deployed file
  allows more.
- **`run --enforce` letting through what it is meant to stop.** A launch it should refuse that
  starts the server, a listed tool, prompt, resource or template the lock does not approve that
  passes through `run` to the client, instructions that differ from the lock's that pass through
  it, or a call, get, read or completion of something withheld that reaches the server (a read by
  its URI as sent or in the canonical form the README describes). Remote servers,
  tool-call arguments and the servers a plugin starts itself are outside what it covers, as the
  README says, and so is a server's own code (below).
- **The runtime hook allowing what its list and mode deny.** A Claude Code MCP tool call that
  `stanchit hook claude-code` lets through when the list on the machine, read as the README says,
  denies it in the mode the list names (another spelling of a server's name or a tool's, a server
  keyed differently from the control plane's key for what `device push` sent), or a crash or hang
  that ends in Claude Code's own failure handling rather than in the hook's "can't decide" setting,
  is in scope. So is the hook printing a tool call's arguments, or writing them to its record.
- **A checkout choosing what stanchit runs or where it writes.** The project under audit must
  not be able to substitute the stanchit that audits it or the command `run` starts (a
  committed `node_modules/stanchit`, a project `.npmrc`, a program first on `PATH`, or on Windows
  a file named like the launcher in the folder the server starts in), choose the
  registry an artifact is checked against, or make `policy export` or `run --log` write through a
  link it planted. [GHSA-x8fr-ph45-66gq](https://github.com/Stanchit/stanchit/security/advisories/GHSA-x8fr-ph45-66gq) was of this kind.
- **Script injection in the shipped workflows, the GitHub Action (`action.yml`) or the CI
  integrations in `integrations/`,** or any other path by which a pull request can make CI run
  attacker-controlled code or exfiltrate a secret.

## What does not count

- **Vulnerabilities in the MCP servers you audit.** Report those to their maintainers. What we do when
  the crawl finds one is in [docs/disclosure.md](docs/disclosure.md). An
  advisory OSV.dev does not hold, or rates differently than you would, is the advisory database's
  to fix.
- **A server that declares one thing and does another.** This is the documented limit of the
  tool, not a defect in it: the lock pins what a server *declares* and which artifact it runs,
  not what the code does. See the Postmark discussion in the README. A backdoor that shipped as a
  new release should be reported as `server.artifact.changed`, and that report going missing is
  in scope. One in a remote server, or behind an artifact whose provenance could not be
  established (listed as unverified), going undetected while the tool definitions were unchanged
  is working as described.
- **A pull request's stdio server running in CI.** `check` starts the servers a config names,
  which is how it reads them; a workflow that runs it on untrusted pull requests with secrets in
  the job (`pull_request_target`, or a self-hosted runner holding credentials) has given those
  secrets to the pull request's author. A config reaching the job's own credentials through
  `${VAR}`, which `check` refuses, is in scope.

  That refusal stops a config from handing a credential to a server; it is not a boundary
  between the two. A stdio server runs as the job's user, as a child of `stanchit`, and can
  read the environment its parent started with (`ps eww` on macOS, `/proc/<pid>/environ` on
  Linux), so everything in the environment of the step that runs `check` or `push` is within
  reach of every server the config names. That includes `STANCHIT_TOKEN`; on GitHub Actions,
  `ACTIONS_ID_TOKEN_REQUEST_TOKEN`; on Buildkite and CircleCI, the agent, which mints an identity
  token for anyone in the step who asks, a reading token for bytes of their choosing included;
  a `--comment` token, which can write on the pull request; and a token that can open issues.
  Those last two are why `stanchit comment --report` and `stanchit issue --report` read a
  `check --json` report from a step that starts no server. Removing a variable from inside the
  process would not help, because a server reads the environment as it was at start. Give the
  step that starts servers only what you would give the servers themselves,
  and run `push` only where the servers it starts are ones you trust. A server reading that
  environment is not a vulnerability in this tool; a config getting a refused variable passed on
  to a server is.

  A step that starts no server is still in the job the servers ran in, and is not a boundary.
  Deliver from a separate job, on a runner that is fresh for it (GitHub-hosted runners are; a
  reused self-hosted runner is not), handed the report as an artifact, as the README's examples
  do. Within one job, two routes reach the later steps:
  - A process the server leaves running. Each stdio server is started as the leader of a process
    group, and when `check` is done with it, exits, or is stopped with SIGINT, SIGTERM or SIGHUP,
    the whole group is ended (on Windows, the server's process tree). A process that leaves the
    group by calling `setsid`, which is what Node's `detached: true` does, is not in it, and keeps
    running after `check` has exited; so does one on Windows whose parent has already exited. It
    can read the next step's environment, a write token included, and rewrite the report before
    `comment` or `issue` reads it.
  - The files a CI runner reads between steps. On GitHub Actions a server can find the paths in
    `GITHUB_PATH` and `GITHUB_ENV` and append to them, and the runner applies what it finds to
    every later step: a folder put first on `PATH`, or a variable such as `BASH_ENV`, decides what
    the next step runs, with no process left running at all. The Action pauses workflow commands
    while it runs, which does not cover these files. Other CI systems whose steps share a shell or
    a machine have their own forms of this.

  A server reaching a later step of its own job by either route is not a vulnerability in this
  tool; one left running inside a server's own process group is.

  `--container` closes all three for the servers a config names: they are in containers, with an
  environment, a filesystem and a process table of their own, and a way around that is in scope
  (above). It does not close these, which are not vulnerabilities in it:
  - The server has the network, and can send what it was given anywhere: the variables its config
    entry names and, when it has it, the project, with whatever a step left in the folder other
    than `.git` and `gha-creds-*.json`.
  - It reaches what a container on Docker's default bridge reaches: ports the machine listens on
    (by its address, the bridge's gateway, or `host.docker.internal` where Docker defines it), other
    containers on that bridge, and the cloud's metadata address, 169.254.169.254, wherever the
    machine itself can reach it. On a cloud runner whose metadata service answers containers, that
    is the machine's role.
  - The stdio servers a plugin brings, which are started on the machine as they are without it, can
    read what the job can. `stanchit` says when it started one.
  - A flaw in Docker or the kernel that lets a container out.
- **A server's own code reaching its client other than through `run`.** `run --enforce` filters
  what passes through it: the server's stdin and stdout. It is not a boundary against the server's
  code. The server runs on the same machine, as the same user, as its client and `run`, and a
  process can reach another process of its own user in ways that do not pass through its stdout,
  through what the operating system lets a user do to their own processes, or by changing the
  client's config, the lock, or anything else that user can write. A server that writes to its
  client that way is not a vulnerability in `run`. To keep a server's code from its client, run it
  in a sandbox (a container or a virtual machine with none of the user's files or credentials), or
  as a user of its own; `--enforce` then checks what it declares.
- **The person whose machine it is getting round the runtime hook.** The hook holds Claude Code's
  agent to the organization's policy on a machine whose owner cooperates. The list
  (`policy.json`), the record and the `stanchit` on `PATH` are that person's to write, and Claude Code
  runs a hook as them, so they can approve anything, record nothing, or leave the hook unable to
  start (which Claude Code lets a call through on, as documented). Only the parts the README says
  the hook does not cover are outside it otherwise: a server it cannot find in the files
  `device push` reads, and every client but Claude Code.
- **A server changing a tool under an approved command.** A client policy names servers by how
  they start and where they are reached; no client compares tool definitions. That is the
  documented limit of `policy export`, and `check` in CI is what reports the change. For a stdio
  server started through `run --enforce`, a changed tool reaching the client is in scope (above).
- **Drift that `check` reports and a human then accepts.** Accepting a change you did not read
  is a process problem; the tool can refuse to make it silent, which is what `review` and
  `init --force` are for, but it cannot refuse to be overridden.

## Supported versions

Pre-1.0: only the latest published version is supported. Fixes go out as a new release rather
than as patches to older ones.
