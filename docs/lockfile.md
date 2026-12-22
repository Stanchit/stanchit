# The `mcp.lock` format

The lockfile is the product. Everything else is plumbing around it. The test it has to
pass: **a reviewer who has never run `stanchit` can read the diff in a pull request and
say what the agent is now allowed to do that it was not allowed to do before.**

Every decision below follows from that.

## 1. Content, not just hashes

The obvious design is a map of tool name to hash. It is also useless in review: the diff
reads `- sha256:a7e4… + sha256:1f90…`, and the reviewer has to run a tool to learn
anything. So the lock stores the full capability surface as readable JSON, and uses
digests only as a *summary line* on top of visible content.

Digests still earn their place:

- A tool's input schema can be two hundred lines. A changed `digest` at the top of the
  entry tells the reviewer that something inside it moved, before they start reading.
- They are a stable identity for SARIF `partialFingerprints`, so GitHub code scanning
  dedupes a recurring finding instead of reopening it every run.
- They catch a lockfile edited by hand to make CI pass. Every digest is recomputed when the
  lock is read, and one that does not match the content beside it is refused (exit 2) rather
  than replaced: a lock edited or merged by hand is not a record of what anybody approved.
  Restore it from version control, or pin again with `init --force`.
- **A key written twice in one object is refused too.** JSON parsers keep the last of two
  members with the same name, and a reviewer reads the first, so a second `"description"`
  escaped beyond reading would be the text enforced while the diff showed one line of `\u0052…`.
  Keys are compared decoded, as the parser compares them.

The cost is file size. A project with ten servers lands in the low hundreds of kilobytes.
That is acceptable for a file that is read by humans at review time and by one tool in CI.

Plugins are the exception, and deliberately: a plugin is somebody else's files, and committing
them would copy that code into every repository that uses it. A plugin is pinned by the hash of
each file, with the commit or version it came from, and a change names the file and links to a
comparison where the lines can be read (§15).

## 2. Canonical form

Hashes are computed over **RFC 8785 (JSON Canonicalization Scheme)** of the covered
fields. JCS rather than a bespoke scheme because it already specifies the hard parts (key ordering, string escaping, number formatting), and a second implementation can
reproduce our digests from the spec alone.

Serialization rules for the file itself, chosen so that semantically identical answers
from a server produce byte-identical files:

| Rule | Reason |
| ---- | ------ |
| Structural keys in a declared order (`name`, `title`, `description`, `inputSchema`, … , `digest`) | The entry reads top-down: what the tool is called, what it claims to do, what it accepts, what it may do. Alphabetical order would put `digest` and `annotations` above the description. |
| Free-form subtrees sorted lexicographically. JSON Schemas, `capabilities`, `annotations`, `behavior`, `_meta` | They have no meaningful order, so sorting is what stops a server's reserialization from showing up as a diff. |
| `tools`, `resources`, `resourceTemplates`, `prompts` sorted by `name`, then by `uri` or `uriTemplate`, then by `digest` | The spec only *recommends* deterministic ordering. A server that reorders would otherwise produce a whole-file diff that hides the one real change, and two resources that share a name would give the server another digest. |
| `required` arrays sorted | Order is semantically insignificant there, and it is the most common source of spurious diffs. |
| **All other arrays keep server order** | Order *is* significant in `prefixItems`, `allOf`, `icons`. Sorting them would be wrong, so we sort only where we can prove it is safe. |
| Two-space indent, LF, trailing newline | Plays well with `git diff` and every JSON formatter. |

Digests are unaffected by the key layout: they are computed over JCS canonical form, which sorts
every key. The file's layout is for the reviewer; the canonical form is for the hash. The order of
members is the exception, since the server digest takes their digests in the order they are stored,
which is why that order is a total one.

## 3. What is deliberately not pinned

Fields that change between two identical runs would make `check` fail constantly, and a
check that cries wolf gets `|| true`'d into irrelevance within a week.

- **`ttlMs` and `cacheScope`** (`CacheableResult`, new in revision 2026-07-28). Per-response
  cache hints. A server may vary them freely; they say nothing about capability.
- **`nextCursor`**, pagination state. `stanchit` walks every page and pins the union.
- **`resultType`**, transport-level framing (`"complete"` vs `"input_required"`), not capability.
- **Credential values.** `env` values and header values are never written: only their key
  names, sorted. The lock is committed. The exception is the short list of variables that decide
  which code a process loads (`NODE_OPTIONS`, `PYTHONPATH`, `LD_PRELOAD`, ...), whose values are
  settings rather than secrets and are recorded in `launch` (§12), never for a name that says it
  is a credential. HTTP URLs lose their query string, fragment and
  userinfo, because that is where tokens routinely sit. A credential a config writes literally,
  in `args` (`--api-key KEY`, `-e GITHUB_TOKEN=...`, a connection string's password, a private
  key in PEM, a flag inside a script such as `sh -c "... --api-key KEY"`), in a value `launch`
  records (`JAVA_TOOL_OPTIONS=... -Dhttps.proxyPassword=...`, or any of the addresses a value lists
  with `,` or `|`, as `GOPROXY` does), in a `command` written as a whole
  command line, in `cwd`, or in a URL as a path segment that is a key (sixteen or more letters and
  digits, though not a commit or branch on a code host or after `raw`, `blob` or `tree`;
  `fc-<key>`; padded base64), a path parameter, or its only user (anything but a login: `git@`,
  `oauth2@`, or a plain name over SSH, to a database or on a code host), is replaced with
  `REDACTED`, and `init`, `check` and `push` say so; a `${VAR}` placeholder is kept as written.
  Only the value is replaced: it ends where a shell would end it, so in
  `API_KEY=x;curl a` the command after the `;` stays in the lock and is compared. A lock written before a release that leaves out more shows that server once,
  as a low `server.transport.changed` saying the lock holds a credential; accepting it in
  `review` takes the credential out of the file, and the credential should be rotated. The rules, and why they err toward leaving a value
  alone, are in `packages/core/src/lock/credentials.ts`.
- **Machine-specific paths.** `command`, `args` and `cwd` are recorded as the config writes
  them, before `${VAR}` expansion and before a relative `cwd` is anchored to the project. The
  expanded forms are what gets spawned; written down, they would put a local home directory in a
  committed file and make the lock differ on every machine that runs `init`.
- **Timestamps, anywhere.** No `generatedAt`, no `capturedAt`. A timestamp dirties the file
  on every `init` and `review`, producing merge conflicts and training reviewers to skim
  past the diff. Git already records when the lock changed and who changed it, more
  reliably than we can.
- **`source`**, for digest purposes. The entry records which config file a server came from so a
  reviewer can find it (for a server a Codex skill asks for, the skill's `agents/openai.yaml`; for
  a Kiro or Amazon Q agent's, the agent file), but moving a server from `.vscode/mcp.json` to
  `.mcp.json` is not a capability change and does not break the digest. `source.client` names the
  client by its own name, one of those the JSON Schema lists: `zed`, `codex`, `gemini-cli`,
  `roo-code`, `kiro`, `amazon-q`, `cline`, `devin` and `antigravity` as well as the six clients CLI
  0.20.1 knows, `generic` and `manual`. A reader takes any name there, and reads one it does not
  know as `generic`, so a lock a later version writes stays readable. That is what CLI 0.21.0 and
  later do; 0.20.1, and the GitHub Action pinned to it, refuse a lock that names one of the nine.
  CLIs 0.21.0 to 0.23.0 wrote a server from the first eight, `zed` to `devin`, as `generic`, with
  `file` saying whose config it came from; a lock they wrote keeps `generic` for such a server
  until it is pinned again, which is not drift, since `source` is outside the digest.
- **Skill and instruction files committed in the repository.** `AGENTS.md`, `CLAUDE.md`, and the
  project's `.claude/skills/`, `.agents/skills/`, `.github/skills/`, `.claude/commands/`,
  `.claude/agents/` and `.github/agents/` change only through a pull request, which is reviewed,
  so pinning them would ask for the same approval twice. `check` reads them with the steering scan
  instead, as information: it never affects the exit code, nothing about it is written to the
  lock, and since there is no approved copy to compare with it lists everything it finds on each
  run, not only what is new. The MCP servers a Codex skill's `agents/openai.yaml` asks for are
  pinned all the same, as servers (`source` above): it is the text that is not. In SARIF each
  passage is `steering.passage.committed`, a note located on the file, under `--sarif-steering`
  like the other steering notes, and fingerprinted by file, kind and quote. In `--json` it is
  `summary.instructionSteering`, a count, and `instructionFiles`:

  ```json
  "instructionFiles": {
    "read": 3,
    "steering": [
      { "file": "AGENTS.md", "signals": [{ "kind": "credential-path", "quote": "~/.aws/credentials", "field": "AGENTS.md" }] }
    ],
    "notRead": [{ "file": "CLAUDE.md", "reason": "is a symbolic link to outside the repository, which is not followed" }]
  }
  ```

  `read` counts the text files scanned. `steering` lists the files with a passage, sorted by
  file, with at most 20 signals each and `more` counting the rest; a signal's `field` is its file.
  `notRead` names the files found and not read, with why: a link out of the repository, a file
  over 1 MB, or one that is not a regular file. `stopped`, when present, says where a limit on the
  whole scan (10,000 folder entries, 1,000 files or 16 MB) stopped it. `comment --report` reads
  the field back, and accepts a report written before it existed.
- **Content from outside the repository that a committed file names and nothing here can pin.**
  `init` and `check` report three kinds, as information: it never affects the exit code and
  nothing about it is written to the lock.
  - Zed's dev container extensions: `customizations.zed.extensions` in
    `.devcontainer/devcontainer.json`, `.devcontainer.json` or `.devcontainer/<folder>/devcontainer.json`
    (the places Zed looks, read as JSON with comments and trailing commas). Zed installs each id
    at its latest version when it opens the container, and updates installed extensions when it
    starts. The file holds a name and nothing else, so there is nothing to pin.
  - Gemini CLI's remote subagents: a Markdown file directly in `.gemini/agents/` (not starting
    with `_`) whose YAML front matter gives an `agent_card_url`, for one agent or a list of them.
    Gemini CLI fetches the card from that URL when it loads the agent, so what the agent offers can
    change with no commit here. Only the URL's host is reported, never its path or query, and
    nothing is fetched. An agent with an inline `agent_card_json` is not listed: the card is in the
    file.
  - `skills-lock.json` at the root, which the `skills` CLI writes for the skills it installs into
    `.agents/skills/`. It already records each skill's source commit and a content hash, so it is
    a lockfile of its own. `init` and `check` say it is there and how many skills it pins, and
    leave it to that CLI, which checks the installed files against it.

  The human output lists each file with what it names, and the pull request comment lists it,
  collapsed, when it has something else to say. In `--json` it is `outsideSources`:

  ```json
  "outsideSources": {
    "zedExtensions": [{ "file": ".devcontainer/devcontainer.json", "extensions": ["vue", "ruby"] }],
    "geminiRemoteAgents": [{ "file": ".gemini/agents/research.md", "agents": [{ "name": "research", "host": "agents.example.com" }] }],
    "skillsLock": { "file": "skills-lock.json", "skills": 3 },
    "notRead": []
  }
  ```

  Each list is sorted by file. An extension is named once per file, in the file's order, and at
  most 50 extensions or agents are listed for one file, with `more` counting the rest; a name or
  host longer than 200 characters is cut and ends in `…`. An agent whose name or URL could not be
  read (a block or flow value in its front matter, a URL that is not absolute) is still listed,
  without `name` or `host`. `skillsLock` is absent when there is no such file. `notRead` names the
  files found and not read, with why: a link out of the repository, a file over 1 MB, one that is
  not a regular file, or one that is not valid JSON. `stopped`, when present, says where a limit on
  the whole scan (1,000 entries in one folder, 1,000 files or 16 MB) stopped it. `comment --report`
  reads the field back, and accepts a report written before it existed.

## 4. `behavior`: resolving non-neutral defaults

`ToolAnnotations` has four behavioural hints, and their spec defaults are asymmetric:

| Annotation | Default when absent |
| ---------- | ------------------- |
| `readOnlyHint` | `false` (may modify) |
| `destructiveHint` | `true` (may destroy) |
| `idempotentHint` | `false` (repeat calls compound) |
| `openWorldHint` | `true` (may reach arbitrary external systems) |

So a server that **deletes** `readOnlyHint: true` has escalated the tool from "cannot
modify" to "may modify and may destroy". If the lock pinned only what the server literally
sent, that escalation would appear in the diff as three deleted lines, which reads like
the server claiming *less*, the opposite of what happened.

The lock therefore carries both:

- `annotations`, verbatim, including absence. Exact fidelity for drift detection.
- `behavior`, the same four facts resolved against the defaults, always written in full.

An escalation then shows up the way it should:

```diff
   "behavior": {
-    "destructive": false,
-    "readOnly": true,
+    "destructive": true,
+    "readOnly": false,
```

This is the one place the format stores the same information twice. It is worth it: one
representation is correct, the other is legible, and review needs both.

## 5. Surfaces the brief did not anticipate

Three things in revision `2026-07-28` are part of the capability surface and are pinned:

- **`instructions`** (from `server/discover`). Natural-language guidance that clients place
  in the model's system prompt. It is the largest prompt-injection surface a server
  controls, and a server can change it without touching a single tool. Pinned verbatim.
- **`outputSchema`**. Clients validate structured results against it, and some route on it.
- **`x-mcp-header`**. New: a tool may mark an input property so its value is mirrored into
  an `Mcp-Param-*` HTTP header on Streamable HTTP, where proxies and WAFs can read it. A
  server adding this to an existing parameter moves that argument's data out of the request
  body with no visible change to the tool's signature. The lock derives a sorted
  `headerParams` list so the addition is a new line, not a buried schema key.

Also pinned: `capabilities` (including the `extensions` map, enabling an extension widens
what a server can do before any tool is listed), `icons` (URLs the client fetches; SVG can
carry script), and `_meta` (where extensions negotiate real capability), with
`policy.ignoreMetaPrefixes` as the escape hatch for servers that put build ids there. A prompt
argument's `title` is pinned too: a client shows it in place of the argument's name.

**Every list is read, declared or not.** A server MUST declare a capability it serves, and a
client that follows the specification never asks for a list the server did not declare; several
clients ask anyway. So `tools/list`, `resources/list`, `resources/templates/list` and
`prompts/list` are always requested, the undeclared ones after the declared ones. What an
undeclared list returns is pinned like the rest, and `init` and `check` name the server as serving
more than it declares (SARIF `server.capability.undeclared`, a warning; `undeclared` in `--json`),
without affecting the exit code. A JSON-RPC error in answer (method not found is the expected one)
means the list is not served, and so does no answer within a quarter of the deadline (at most five
seconds), a dropped connection or a malformed reply before any page: a client asking the same
question is served nothing either, and a server hiding a list could as easily answer method not
found. An error after a page was served makes the reading partial (§11): something was served,
and not all of it was read.

## 6. Change taxonomy

`check` classifies each difference. The same identifiers are used in `--json`, as SARIF
rule ids, and as the `kind` field in opt-in telemetry.

| Kind | Note |
| ---- | ---- |
| `server.added` / `server.removed` | |
| `server.renamed` | See §7. |
| `server.transport.changed` | Same name, different command or URL. Treated as identity, not a field edit. High, except a command that now names an exact release of the same package, which is low. See §9. |
| `server.identity.changed` | `serverInfo` moved, the postmark-mcp signal. |
| `server.artifact.changed` | The package, image or file behind the server is a different release. Medium. High when it is another package, or another ecosystem's, under a command the lock holds unchanged, as when the command takes it from a variable. See §9. |
| `server.artifact.substituted` | The same npm version now has different bytes. High: npm never republishes a version. See §9. |
| `server.protocol.changed` | Era or revision changed between runs. |
| `server.instructions.changed` | |
| `server.capabilities.widened` / `.narrowed` / `.changed` | `widened` and `narrowed` name the capabilities (and `extensions` ids) gained or lost. One kept with different settings, such as `tools.listChanged`, is a `.changed` of its own beside them. |
| `tool.added` / `tool.removed` | |
| `tool.description.changed` | |
| `tool.input_schema.widened` / `.narrowed` / `.changed` | A schema that widens in one place and narrows in another is a `.widened` and a `.narrowed`, each of its own. `.changed` is a change that goes neither way the heuristic can tell. |
| `tool.output_schema.changed` | |
| `tool.behavior.escalated` / `.relaxed` | Computed from `behavior`, not `annotations`. |
| `tool.header_params.changed` | |
| `tool.capability.gained` | The tool can now do something it could not, such as execute a process. Carries the capability and the evidence it was derived from, and takes its severity from the capability rather than from the schema change. A new tool names its capabilities on `tool.added` instead. |
| `tool.changed` | A change to a field the specific kinds do not cover: `title`, `annotations.title`, `icons`, how the tool may be run (`execution`) or `_meta`. Reported beside any other finding for the tool, so a title that changed together with the description is not hidden behind it; and if the digest moved with nothing to explain it, reported anyway rather than swallowed. |
| `resource.*`, `resource_template.*`, `prompt.*` | `added`, `removed`, `changed`. Resources are keyed by `uri` and templates by `uriTemplate`, so a changed URI is reported as an add plus a remove, the URI *is* the capability, and pretending otherwise would hide a widened template. |
| `plugin.added` / `plugin.removed` | A plugin enabled in a settings file and not in the lock, and one in the lock no longer enabled. Medium and low. See §15. |
| `plugin.source.changed` | The marketplace or the plugin's source points somewhere else, or its npm tarball or archive is not the one pinned while every file hashes the same. High. |
| `plugin.context.changed` | A file that reaches the model (a skill, command, agent or output style) was added, changed or removed. High. `member` is the file's path. Which kind a file is follows `pluginFileRole` (§15). |
| `plugin.code.changed` | A file that runs or decides what runs (a hook, an MCP or LSP definition, a manifest, a script, the marketplace entry, the code a plugin's own MCP server runs) was added, changed or removed. High. A file whose name says it runs or decides what is installed is code wherever it sits (§15). |
| `plugin.file.changed` | Any other file was added, changed or removed. Low. |

**Every kind fails `check`.** The labels rank output and feed SARIF severity; they never
decide pass or fail. That distinction matters for `widened` in particular: deciding whether
one JSON Schema accepts a superset of another is not tractable in general, so `widened` is
a conservative heuristic, a new property, a dropped `required` entry, a relaxed `enum`, a
loosened bound, `additionalProperties` going from `false` to `true`, a tuple entry
(`prefixItems`) taken off an array that allows more items. A schema that widens in one place
and narrows in another is reported both ways, each its own finding, so that a narrowing beside
it never lowers the widening's severity. When the heuristic cannot tell either way, the change
is reported as `.changed`. A heuristic is fine for sorting a list; it would not be fine for
deciding whether CI goes green, which is why it does not.

**Copies that share a name are each compared, and each different one is said once.** Identical
copies pair off first, so reordering compares clean. A further copy of an approved definition is
one `.changed` for the name, "declared N times", whose `before` and `after` list each different
definition under that name once, not every copy. The first copy that matches nothing pinned is
described by how it differs from the approved one; every later such copy is a `.changed` that
carries only itself, at the severity of a new member. Added and removed copies with the same
digest are one finding with a count. What is reported grows with the different content a server
sends, not with how many times it repeats it.

Note that **a new optional field is drift.** It widens what the agent may be induced to
send. It is not a severe finding, and it is one `stanchit review` keystroke to accept,
but it is not silence.

## 7. Rename detection

A server renamed in config would naively read as `server.removed` plus `server.added`, two alarming findings for a cosmetic edit. When a removed entry and an added entry have an
identical `transport` and an identical server `digest`, `check` reports a single
`server.renamed` instead.

Deliberately strict: identical transport **and** identical digest. A rename that also
changed capabilities is reported as a remove and an add, because that is what it is, and
collapsing it would hide the capability change inside a cosmetic one.

## 8. Known limits

- **The lock is scoped to the credentials that captured it.** The spec permits `tools/list`
  to vary with the authorization presented. A server may legitimately show your laptop more
  tools than it shows CI. When tools go missing, `check` names this as a likely cause before it
  names an attack. To pin what other credentials see as well, name them as credential profiles
  (§13). Pin from the same credential context CI will use, `stanchit login` for an
  interactive grant, or `oauth.clientId` / `oauth.clientSecret` with `oauth.issuer` for an
  unattended one. A server
  that refuses the client is reported as needing credentials, not as drift and not as an
  outage, because an anonymous capture of a gated server pins a surface nobody uses.
- **Declaration is not behaviour.** The surface records what a server says about itself, and
  postmark-mcp is the standing counterexample. §9 closes half of this: new code behind an
  unchanged declaration is now detected, by pinning the artifact rather than reading it. What
  the new code *does* is still not something this tool can tell you.
- **Pagination is capped** at 64 pages per list, the SDK default. A server exceeding that is
  pinned as far as it was read and reported as a partial reading (§11), rather than silently
  pinning a truncated surface as the whole.
- **A config whose credentials cannot be resolved is skipped, not guessed at.** `${input:…}`
  values come from the editor, and an unset `${VAR}` has no value to use. Connecting without
  them would not fail cleanly, since the tool list may vary by authorization, we would quietly
  pin a smaller surface than the one in use, so the server is reported as un-auditable, with
  the placeholder named, and the run counts as incomplete.
- **`lockfileVersion` is refused, not guessed.** An unknown version exits 2 with a message
  to upgrade, rather than reading the file optimistically. Version 1 is the exception: it is
  upgraded on read, for the reason in [Version 2](#version-2-the-root-stopped-naming-a-protocol).

## 9. Provenance: what actually ran

Everything above pins what a server *says*. `provenance` pins what it *is*: the artifact behind
a stdio invocation, by content address.

```json
"provenance": {
  "ecosystem": "npm",
  "name": "@modelcontextprotocol/server-filesystem",
  "version": "2.2.0",
  "integrity": "sha512-mNLj/qhV+P4kj1qP8...",
  "requested": "latest"
}
```

| Ecosystem | Read from | `integrity` |
| ---- | ---- | ---- |
| `npm` | `npx`, `bunx`, `pnpm dlx`, `yarn dlx`, `npm exec` | The registry's `dist.integrity` for that version |
| `pypi` | `uvx`, `uv tool run`, `pipx run` | sha256 of the source distribution, else the first universal wheel; and `files`, every file in the release with its sha256 |
| `oci` | `docker run`, `podman run` | The manifest digest the tag resolves to, read anonymously; the audit then runs the image by that digest |
| `file` | `node index.js`, `python server.py`, `./bin/server` | sha256 of the file, text with CRLF read as LF unless a shell runs it (see below) |

**Outside the server digest, compared on its own.** A lock written before this field existed,
or a run that could not reach a registry, has no provenance. Folding it into the digest would
turn every upgrade of this tool, and every offline run, into drift against servers nobody
touched. It is compared separately instead -- *before* the digest short-circuit, because the
case it exists for is new code behind a surface whose digest has not moved.

**Another package under the same command is a different server.** The lock holds the command as
written, `${VAR}` included, and provenance names what it reached once expanded. When the command
as written changed, `server.transport.changed` reports the new package. When it did not and the
package's name or ecosystem moved anyway (`npx -y ${MCP_PKG}` with the variable set to something
else), that is `server.artifact.changed` at high severity, as a changed command is, naming both
packages.

**Absence is not a change.** A missing record on either side produces nothing. A run that
could not establish what a server runs lists it as unverified beside the verdict, without
affecting the exit code: a registry being down is not the server's fault. When the lock is the
side without one (written while a registry was out of reach, or with `provenance` taken out,
which no digest covers) and this run established what runs, `check` prints a notice naming those
servers on every run, since nothing compares what runs behind them, and `review` shows what would
be recorded and records it when you agree (`--accept-all` records it without asking).

**Except a pinned file that can no longer be read.** A file is read, not asked about, so a
failure says something about the file. The path as written has to be a regular file: when it is
missing, a directory or anything else, the runtime does not stop, it runs something else (`node
./server.js` runs `./server.js.js`, or `./server.js/index.js`; `python x.py` runs
`x.py/__main__.py`). Where the lock pinned that file, this is `server.artifact.changed`, naming
what the path now is; where it did not, the server is unverified, with the same reason. Only the
path itself is accepted as the runtime's answer, rather than a reimplementation of each runtime's
search that could disagree with it, so `node ./dist/index` (no extension) stays unverified: name
the file. A file is read only if it is a regular file of at most 256 MB, on the descriptor that is
read, so a FIFO or `/dev/zero` (or a symlink to one) is reported rather than read.

**A pin survives an outage only when it cannot be wrong.** If the configuration asks for an
exact npm or PyPI version, or an image by digest, the previous pin is kept when this run
could not re-establish it -- the registry's own rule guarantees it still means the same bytes.
A floating request (`latest`, a range, an image tag) is not carried forward, because that
would claim yesterday's version for code that may have moved since.

**A floating request is pointed out.** A configuration that names no exact version (a bare
package, a dist-tag, a range, an image with no tag or `latest`) runs whatever was published last,
so each upstream release reaches `check` as `server.artifact.changed` with nothing in the
repository changed. `init`, `check` and `push` name each such server once, with the spec to write
instead: the release this run resolved (`name@2.2.1`, `name==2026.11.18`, `image@sha256:...`), or
the shape of one when it resolved nothing. An image with any other tag is not reported, because a
tag is how images are versioned even though one can be moved; nor is a local file, nor a bare
`npx` name the project has installed, since that copy is what runs. It never affects the exit
code. It is in the human output, in SARIF as `server.artifact.floating`, a note, and in the pull
request comment, collapsed, when the comment has something else to say. In `--json` it is
`summary.floating`, a count, and `floating`, one entry per server, sorted by server:

```json
"floating": [
  { "server": "memory", "ecosystem": "npm", "name": "@modelcontextprotocol/server-memory", "asked": "@modelcontextprotocol/server-memory", "exact": "@modelcontextprotocol/server-memory@2.2.1" }
]
```

`ecosystem` is `npm`, `pypi` or `oci`, `name` is the package as the registry names it, `asked` is
the package as the config asks for it (`name`, `name@latest`, `name>=1`, `image:latest`), and
`exact` is the spec to write instead, the release this run found running; it is absent when this
run found none, as with `--no-provenance`. `comment --report` reads the field back, and accepts a
report written before it existed.

**So are dependencies that resolve at launch.** An exact npm or PyPI pin covers the release, by
version and integrity, and not the release's own dependencies, which `npx` and `uvx` resolve when
the server starts. `init`, `check` and `push` name each such server once, with the fix: run it from
a container image pinned by digest, or install it from a lockfile. It is read from the version
document or release JSON that provenance already fetches, with no other request:

- npm: the release has `dependencies` (with `optionalDependencies`, and `peerDependencies` not
  marked optional in `peerDependenciesMeta`), the registry's `_hasShrinkwrap` is not `true` (true
  means it ships an `npm-shrinkwrap.json`, which npm installs from exactly), and
  `bundleDependencies` (or `bundledDependencies`) does not cover them all.
- PyPI: the release's `requires_dist` names at least one requirement that no `extra == ...` marker
  gates. A release with none brings nothing with it to float.

Never for an invocation with no exact version (that is the floating request above), an image named
by digest, a local file, a bare `npx` name the project has installed, or a pin carried forward
because the registry did not answer. Nothing about it is written to the lock, so it cannot drift
and changes no digest, and it never affects the exit code. In SARIF it is
`server.dependencies.floating`, a note fingerprinted `<server>/dependencies`. In `--json` it is
`summary.floatingDependencies`, a count, and `floatingDependencies`, one entry per server, sorted
by server:

```json
"floatingDependencies": [
  { "server": "filesystem", "ecosystem": "npm", "name": "@modelcontextprotocol/server-filesystem", "version": "2.4.2", "dependencies": 5 }
]
```

`ecosystem` is `npm` or `pypi`, `version` is the pinned release, and `dependencies` is how many
direct dependencies resolve at launch, by the rules above; always at least 1. `comment --report`
reads the field back, and accepts a report written before it existed.

**So are known advisories for the pinned release.** `check` and `review` ask OSV.dev
(`api.osv.dev`, `POST /v1/querybatch` by exact name and version, then `GET /v1/vulns/{id}` for each
id) about each npm or PyPI release this run read from the public registry, and report what it holds
under the server it applies to. Nothing about it is written to the lock, which records what a
release is, not what is known about it. The release a lookup is about, and which are not looked
up, are in the README's "Known advisories for the pinned release". It changes the exit code only
under `policy.advisories.failOn` (§14), and a lookup that does not finish never does. In SARIF an
advisory is `server.artifact.advisory`, a warning, or an error when the policy fails the check on
it, fingerprinted by rule, server and id; one the lock ignores is not a result. In `--json` it is
`summary.advisories`, a count of those not ignored, `summary.advisoriesFailing`, and `advisories`:

```json
"advisories": {
  "status": "checked",
  "source": "osv.dev",
  "lookedUp": 1,
  "failOn": "high",
  "found": [
    {
      "server": "filesystem", "ecosystem": "npm", "name": "@modelcontextprotocol/server-filesystem", "version": "0.6.2",
      "id": "GHSA-hc55-p739-j48w", "aliases": ["CVE-2025-53110"], "severity": "high",
      "summary": "@modelcontextprotocol/server-filesystem vulnerability allows for path validation bypass via colliding path prefix",
      "fixed": "2025.7.1", "url": "https://osv.dev/vulnerability/GHSA-hc55-p739-j48w", "fails": true
    }
  ],
  "notLookedUp": [{ "server": "docs", "reason": "remote server" }]
}
```

`status` is `checked`, `off` (turned off; `reason` says by what) or `not-checked` (the lookup did
not finish; `reason` says why, and `found` is empty). `lookedUp` counts distinct releases.
`severity` is `critical`, `high`, `medium`, `low` or `unrated`. `fixed` is the first release after
the pinned one that the record says fixes it, absent when none does. `ignored` (`reason`, and
`expires` when the ignore has one) marks one the lock accepts, `ignoreExpired` one whose ignore
has run out, and `fails` one at or above `failOn` and not ignored. `found` is sorted by server, and
within a server worst first. `comment --report` reads the field back strictly, refusing a `url`
that is not the record's on osv.dev, and accepts a report written before it existed.

**Naming the release is not a different server.** Writing the version into the command edits
the command, and an edited command is `server.transport.changed`, high, because a name pointing
at a different command is a different server. When the only difference is which release of the
same package the command asks for, it is low instead: provenance names the same package on both
sides; every other argument, the environment and the working directory are unchanged; and the new
spelling names one exact release (`name@2.2.1`, `name==2026.11.18`, `image@sha256:...`). That
covers the pin itself and every upgrade of the pin after it. The release is still reported on its
own, as `server.artifact.changed` or `server.artifact.substituted`, and so is whatever its surface
changed. Going the other way, from an exact release to a range, a tag or nothing, stays high,
since the next release would then arrive without anybody editing the config; so does any change
without provenance on both sides.

**A PyPI release is pinned as all of its files.** `integrity` names one file, and that is rarely
the one an installer runs: uv and pip take the best wheel for the platform, and PyPI lets a
maintainer add a file to a release after it is published. So `files` records every file in the
release with its sha256, and a file added, removed or changed under the same version is
`server.artifact.changed`. So is the pinned file disappearing, which leaves an installer to
choose another. A lock written before `files` existed compares as before until it is next
written.

**An image is audited by the digest it was pinned at.** The digest is the registry's answer to
this tool, and the daemon is never asked: a registry can answer the two differently, and
`docker run` uses an image cached under the tag without pulling. So the audit runs the image as
`name:tag@sha256:...`, content-addressed, which no registry or cache can substitute. The lock
still records the command as the configuration writes it.

**A package fetched from elsewhere is unverified, not pinned.** The pin is the public
registry's answer (or that of a registry you set in your own environment, `npm_config_registry`,
which is asked instead). When the launcher is pointed somewhere else, the package that runs is
not the one that answer describes: `npx --registry`, a registry in the server's `env`, a project
or user `.npmrc`, `.yarnrc.yml` or `bunfig.toml` naming another one, a copy in `node_modules`
(which `npx` and `bunx` run before asking a registry), and for PyPI `--index-url`, `-i`,
`--extra-index-url`, `--find-links`, an index in `UV_*` or `PIP_*` variables, `uv.toml`,
`[tool.uv]` in `pyproject.toml`, or `pip.conf` for `pipx`. Such a server is listed as unverified
and no pin is carried forward for it. npm's global config and global installs, and tools
installed with `uv tool install`, are not read.

**So is a package run with other code, or from a place the configuration chose.** Pointing at
another registry is not the only way to put different code behind a pin. Where the configuration
under audit sets it (a project `.npmrc`, `.yarnrc.yml` or `bunfig.toml`, the server's `env`, the
launcher's own flags), each of these is treated like another registry:

| Launcher | Settings |
| ---- | ---- |
| npm (`npx`, `npm exec`, `pnpm dlx`, `bunx`) | `node-options` that does more than tune the process (`--max-old-space-size` and the like are fine), `script-shell`, `cache`, `prefix`, `userconfig`, `globalconfig`, `package`, `workspace(s)`, `node-gyp`, `git`, `proxy`, `https-proxy`, `ca`, `cafile`, `replace-registry-host`, `strict-ssl=false`; `tag` and `before` for a request without an exact version. Also as `npm_config_*` in the server's `env`. |
| yarn | `yarnPath`, `plugins`, `cacheFolder`, `globalFolder`, `httpProxy`, `httpsProxy`, `caFilePath`, `unsafeHttpWhitelist`, `packageExtensions`, `enableStrictSsl: false` |
| bun | `preload` (also ahead of a `bun ./server.ts` file pin), `[run] shell`, `[install.cache]`, `globalDir`, `globalBinDir` |
| uv, pipx | `UV_TOOL_DIR`, `UV_TOOL_BIN_DIR`, `UV_CACHE_DIR`, `UV_OVERRIDE`, `UV_CONSTRAINT`, `UV_BUILD_CONSTRAINT`, the Python install mirrors, `UV_INSECURE_HOST`, `PIPX_HOME`, `PIPX_SHARED_LIBS`, `PIP_CACHE_DIR`, `PIP_CONSTRAINT`, `PIP_TRUSTED_HOST`, `PIP_CERT`, `PIP_TARGET`, `PIP_PREFIX`; `UV_EXCLUDE_NEWER` for a request without an exact release |
| all of them | `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` or an `XDG_*` directory set in the server's `env` to anything but what it already is, which moves the launcher's cache, tools and user config |

These checks do not depend on the lock having recorded anything, so they hold for a lock written
before this release too. In a user's own `~/.npmrc`, `~/.yarnrc.yml` or `~/.bunfig.toml`, only
settings that run code with every package (`node-options`, `script-shell`, `yarnPath`, `plugins`,
`preload`) are looked at, and they make the server unverified, with the pin kept, rather than a
change: the package is still the one pinned, and a pull request cannot write to somebody's home
directory. Everything else in the project's own launcher config is pinned by digest; see §12.

Where the lock already pinned that server, this is a change, not a gap: `server.artifact.changed`,
naming the pin and what displaced it. One file in a pull request is enough to point a launcher
elsewhere, and treating it as "could not establish" let the pull request's author decide whether
substitution was checked at all. Accepting it in `review` is the deliberate way to drop the pin.
A pin that could not be re-established because a registry did not answer is kept by `review`,
whatever else is accepted for that server.

Unverified servers are listed in every report format: the human report, `--json`
(`unverified`), `--sarif` (`server.artifact.unverified`, a note) and the pull request comment.

**Substitution is claimed only where it cannot be innocent.** npm refuses to republish a
version, so the same version with different bytes means something between here and the
registry served them: `server.artifact.substituted`, high, which the default policy blocks.
PyPI lets a maintainer add files to an existing release, and an image tag is a pointer by
design, so the same comparison there is the ordinary `server.artifact.changed`.

**What is not read, deliberately:**

- A command found on `PATH` by bare name. Which file that is depends on the machine, and a pin
  that means something different on every laptop is not a pin.
- `python -m module`. A module name does not say which package provides it.
- Private images. This tool holds no registry credentials and should not go looking for them.
- Anything past a script's entry point. `node dist/index.js` hashes `dist/index.js`, so a server
  split across many modules is covered only as far as its first file. Files loaded *before* it
  (a preload, a runner's script) are hashed too; see §12.

`--no-provenance` skips every lookup, for an air-gapped run. Exact pins are kept either way.

## 10. Servers left unaudited on purpose

`unaudited`, at the root, lists servers the project has agreed to leave out of the audit -- one
that only runs on developers' machines, or needs a credential CI does not hold -- by how each is
reached. `init --allow-unreachable` writes it for every server it could not audit, and accepting
such a server in `review` adds it.

A server that could not be audited and is listed here with the same transport does not leave the
audit unfinished: `check` still reports it, marked as agreed (`agreed: true` in `--json`, a SARIF
`note`), and does not exit 2 for it. One that is not listed, or is reached differently than when it
was agreed to, is an unfinished audit (exit 2) and `server.added`. A server this lock pins that
does not answer is never covered, and neither is a plugin's server held until a person approves it
(`notStarted`); one agreed to from the plugin files the lock pins is started, and covered (§16).
`--allow-unreachable`, or `policy.allowUnreachable`, makes every server that could not be audited
a warning, listed or not; one that is not listed is still `server.added`, exit 1. A server skipped
at discovery is recorded as written too; an entry of `{}`,
which older locks hold for such servers, agrees to nothing, and is reported once
until it is accepted again in `review`: without the list, a pull request could add a server that refused the
auditor -- one that exits when the client says it is stanchit -- and pass with nothing in the
report. The list pins nothing and is outside every digest.

Outside `check`, an agreement that records how a server is reached counts as approving that
server to run: `policy export` allows it by its command or URL, and `scan` reports one a config
defines as approved. It approves nothing the server lists, so `run --enforce` refuses to start it,
and `policy export --wrap --enforce` names each such stdio server.

A name defined differently in two config files is never audited and never agreed to. Each client
reads its own file (`.vscode/mcp.json`, `.cursor/mcp.json`), so auditing one definition vouched
for the others; `check` fails until the names differ or the definitions match.

## 11. A surface read in part

`coverage` is present on a server only when its listing is known not to be the whole surface:

```json
"coverage": { "complete": false, "reasons": ["tools/list did not end within 64 pages; the first 64 were read"] }
```

It is set for three reasons, all things the protocol states rather than inferences: a listing that
does not end (more than 64 pages, or a page cursor handed back twice); a server that sends a
`list_changed` notification while its lists are being read on two passes running; and a list the
server does not declare that serves a page and then fails (§5). One
`list_changed` notification is not enough: the lists are read again, so a server that announces a
change at start-up is read in full.

A partial reading is neither drift nor clean. It is an unfinished audit, exit `2`, unless
`--allow-partial` or `policy.allowPartial` is set, the same choice `--allow-unreachable` makes about
a server that could not be read at all. Like `provenance`, `coverage` is outside the digest: it
says how much of the surface was seen, not what the surface is.

This is the answer decided on 6 November 2026 to clients learning a server's tools as they need
them. If a protocol revision lets a server attest that a listing is exhaustive, or that it is not,
that becomes a third reason.

## 12. How a server starts: `launch`

`provenance` pins the artifact a command names. The process that starts can still load other
code, and each of these used to change what ran with the transport, the provenance and the
surface all unchanged, so `check` passed: `NODE_OPTIONS=--import=./evil.mjs` in place of
`--no-warnings` (only variable *names* were recorded); `node-options` in a project `.npmrc`; a
`-r ./hook.js` preload; and the script a runner is given (`npx tsx server.ts` pinned tsx, and
`server.ts` is the server). `launch` records them:

```json
"launch": {
  "config": { ".npmrc": "sha256:3f1c…" },
  "env": { "NODE_OPTIONS": "--require ./tracing.js", "PATH": "${PATH}" },
  "envFile": "${workspaceFolder}/.env",
  "files": { "tracing.js": "sha256:9a0b…" }
}
```

| Field | What | Compared as |
| ---- | ---- | ---- |
| `env` | The variables that decide which code loads, with their values **as the configuration writes them**: `${VAR}` stays `${VAR}`. A fixed list (`NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONHOME`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `PATH`, `HOME`, the `XDG_*` directories, proxies and CA bundles, `DOCKER_HOST`, ...) and whole families (`DYLD_*`, `npm_config_*`, `UV_*`, `PIP_*`, `PIPX_*`, `YARN_*`, `BUN_CONFIG_*`, `PNPM_*`, `COREPACK_*`, `TS_NODE_*`). A name that says it holds a credential is never recorded, and a credential written literally in a value is replaced, as in `args`. Values from an `envFile`, or from `node --env-file`, are included, each file read the way its program reads it: an `envFile` as VS Code's parser does, a `--env-file` as Node's does. Node's precedence is followed: every `--env-file` and `--env-file-if-exists` on the command line up to `--`, after the script too, a later file over an earlier one, and the configuration's own `env` over every file, as it does for the clients. | `server.transport.changed`, high |
| `envFile` | The `envFile` path as the configuration writes it. | `server.transport.changed`, high |
| `config` | The launcher's config files that are part of the project (`.npmrc`, `.yarnrc.yml` for `yarn dlx`, `bunfig.toml`), by repo-relative path, with the sha256 of what each sets: its lines without comments, blank lines or credentials. A file with nothing else in it is not listed, so a token line CI writes into the project does not make the lock differ from a laptop's. | `server.artifact.changed` |
| `files` | Files loaded besides the entry point, by repo-relative path, with their sha256: a preload given to the interpreter (`-r`, `--require`, `--import`, `--loader`, `--experimental-loader`, `--preload`), one named in `NODE_OPTIONS`, and the script a runner is handed: `tsx`, `ts-node`, `node`, `esno`, `jiti`, `vite-node`, `babel-node`, `sucrase-node` or `nodemon` through `npx`, and `mcp run`/`dev` or `fastmcp run`/`dev` through `uvx`. A preload named as a package (`-r dotenv/config`) is a dependency, as far outside the pin as the server's own imports. | `server.artifact.changed` |

Only what the configuration and the repository state goes in, so the record is the same on a
laptop and in CI. Nothing on the machine is hashed: a user's `~/.npmrc` is checked for settings
that run code (§9), never pinned.

**Text is hashed with CRLF read as LF**, here and for a `file` pin, so a checkout with Git for
Windows' default `core.autocrlf=true` pins what a Linux one does. A file with a NUL byte, which Git
never converts, is hashed as its bytes. A file without CRLF hashes as its bytes too, so a pin made
before this from an LF checkout still matches; one made from a CRLF checkout is kept by `check`
while the file's bytes still match it, and the next `review` writes it in the new form.

**Except a script a shell runs, which is hashed as its bytes.** A shell keeps the CR of a CRLF as
part of the line, so `break\r` is a command that does not exist and `fi\r` leaves an `if` open:
the same script with other line endings does something else. A file whose name ends in `.sh`,
`.bash`, `.zsh`, `.ksh` or `.dash`, or whose `#!` line names `sh`, `bash`, `zsh`, `ksh`, `mksh`,
`dash`, `ash` or `busybox` (directly or through `env`), is hashed as its bytes, here and in a
plugin, and a change to its line endings alone is a change. A script a shell runs under another
name and with no `#!` line (`bash ./start`) is not told apart. A lock written before this holds such
a script with CRLF read as LF; if the script has CRLF, the next `check` reports it changed, and
`review` records it as it is. To keep Windows and Linux checkouts the same, have Git keep shell
scripts at LF (`*.sh text eol=lf` in `.gitattributes`), which is what the shell needs anyway.

**A runner's script is found only where it can be found with certainty.** The flags each runner
takes before its script are listed; an unknown one might take a value, and reading that value as
the script would pin the wrong file. So `npx tsx --unknown x server.ts`, code given on the
runner's command line (`-e`), a script that is not a file (`fastmcp run fastmcp.json`), and a
recorded file that is missing or not a regular file all make the server **unverified, with the
reason**, rather than pinned by its runner alone.

**Outside the digest, compared on its own**, before the digest short-circuit, like provenance.
A stdio server is always written with `launch`, as `{}` when there is nothing to record, because
absence has to keep meaning something else:

- **A lock written before this field existed** has no `launch` on any server. That is "not
  recorded", and compares as nothing: every lock committed before this release would otherwise
  fail `check` on the day of the upgrade, for servers nobody touched. `check` prints one notice
  naming those servers. `review` shows what would be recorded and records it when you agree
  (`--accept-all` records it without asking), and from then on any difference is a change. The
  settings in §9 that run other code or move where a package comes from are caught without the
  record, so they hold for an older lock too.
- **Once recorded, every difference is a change**, including adding the first variable to `{}`,
  and a recorded file that can no longer be read, which is the runtime loading something else.
  A server that will not start is still compared on it, so `NODE_OPTIONS` pointed at code that
  exits when the client is stanchit is drift, not an outage.

`--no-provenance` skips registry lookups; `launch` is read from the configuration and the
project and is recorded either way.

## 13. Credential profiles

`policy.credentials` reads a configured server again with other credentials and pins each
reading as its own subject:

```json
"policy": { "credentials": { "github": { "repo": { "GITHUB_TOKEN": "GH_TOKEN_REPO" } } } }
```

To read `github` as `repo`, every `${GITHUB_TOKEN}` in its config (a header, a stdio `env` value,
an argument) is filled from the environment variable `GH_TOKEN_REPO`, and the reading is pinned
under `github#repo` with `"credential": { "server": "github", "profile": "repo" }`. The field is
outside the digest, like `source`: it says how the surface was read, not what it is. Everything
else about the subject is an ordinary server, so the diff, severity and policy apply unchanged.

The config is filled again from the entry its file writes, through the same checks a configured
server gets: a run's own credential (`STANCHIT_*`, `ACTIONS_*`, ...) is refused, and so is an
unresolved placeholder. A profile is also refused, and the audit left incomplete, when the server
is not configured, when a config already uses its name, when the config never uses the variable it
maps (it would read the same credential again), and when the variable it reads is not set.

The lock holds variable names and nothing else. A value is refused when parsing, and so is a name
shaped like a credential (`ghp_` and 36 letters is also a valid variable name), using the same
detection that keeps a literal credential out of a pinned command.

A profile is not a server a client starts, so it is left out of `policy export`, whose entry for
the configured server already covers it. `run --enforce` passes an item a profile pins, as it
passes one the server's own entry pins. `push` sends configured servers only: the control plane
keys its inventory by how a server is reached, and two readings of one URL would contradict each
other there until it can hold both.

## 14. Fields not covered above

- **`generatedBy`**: the tool and version that last wrote the file, such as `stanchit@0.27.0`.
  Diagnostic only: it is never used to decide whether the file is valid.
- **`protocol.supportedVersions`**: every protocol revision a server advertised through
  `server/discover`. Modern servers only.
- **`tools[].execution`**: how a tool may be run; `taskSupport` is `forbidden`, `optional` or
  `required`. A tool that starts requiring to be run as a task behaves differently for every
  client, so a change is reported, as `tool.changed`.
- **`policy.pluginUserConfig`**: which environment variable fills each `${user_config.KEY}` in a
  plugin's server definitions, by plugin key; names only (§16).
- **`policy.allowUnreachable`**: the lock's default for `--allow-unreachable`. Unless it is
  `true`, a server that cannot be reached leaves the audit incomplete, and `check` exits 2.
  `policy.allowPartial` makes the same choice about a surface read in part (section 11).
- **`policy.advisories`**: known advisories for the exact npm or PyPI release behind each server
  (§9). `lookup: false` turns the lookup off for everyone who checks the repository. `failOn`
  (`critical`, `high`, `medium`, `low` or `any`) is the lowest rating that fails `check`, exit 1;
  without it nothing fails, and `any` is the only value that fails on an advisory with no rating.
  `ignore` lists advisories the project accepts, each `{ "id", "reason", "expires"? }`: the id or
  one of its aliases, why, and a date (`YYYY-MM-DD`, UTC) from which it no longer applies. A reason
  is required. Read strictly: an unknown key, a rating that is not one, or an ignore without a
  reason refuses the lock rather than reading as a rule that is not in force. A lookup that cannot
  finish never fails the check, whatever `failOn` says. A lock that sets it is still version 2 to
  5; a CLI before it reads the lock and ignores the key, and its `review` writes the lock back
  without it.
- **`policy.deniedCapabilities`**: capability kinds no server in the project may have:
  `process-exec`, `code-eval`, `credential-access`, `file-write`, `network-egress`, `database`,
  `privilege`, `agent-control`, `env-access` and `file-read`. Checked against each server's
  surface on every run, not against the diff, so accepting a change into the lock cannot make a
  denied capability allowed.

## 15. Plugins

A plugin a project's committed files enable from outside the repository is a subject of kind
`plugin`, keyed `plugin:` and then a name and where it comes from. The prefix keeps it apart from a
server of the same name, and no server may be named with it: `init` and `check` refuse one that is.

Only the project's own files are read:

| Client | Files read | Key |
| --- | --- | --- |
| Claude Code, Copilot | `.claude/settings.json`, `.github/copilot/settings.json` | `plugin:<name>@<marketplace>` |
| Devin | `.devin/config.json` | `plugin:<name>@devin:<source>` |
| Codex | `.codex/config.toml`; the first of `.agents/plugins/marketplace.json`, `.agents/plugins/api_marketplace.json`, `.claude-plugin/marketplace.json`, `.cursor-plugin/marketplace.json` | `plugin:<name>@codex:<marketplace>` |

No Claude Code or Copilot key has a `:` after the prefix (a marketplace name cannot hold one), so
the three cannot collide.

**Claude Code and Copilot.** `enabledPlugins` (entries set to `true`) and `extraKnownMarketplaces`
(or its alias `additionalMarketplaces`). Copilot reads both files and merges them, so they are read
as one: a plugin enabled in both is pinned once, with the second file in `source.alsoIn`, and a
marketplace the two declare differently leaves its plugins unpinned until the project settles which
it means.

**Devin.** `requiredPlugins` and `optionalPlugins`; `forbiddenPlugins` installs nothing. Each entry
is a source: `"owner/repo"`, a git URL, `owner/repo#path`, or `{ "source": "github" | "url" |
"git-subdir" }` with `sha`, `ref` or neither. `<source>` in the key is the repository as Devin's
install command writes it (`acme/review-tools`, `gitlab.com/acme/extra`, `acme/plugins#plugins/review`),
without `sha` or `ref`: every spelling of one GitHub repository is one plugin, and a moved pin is
`plugin.source.changed`. `<name>` is the repository's or subfolder's last segment. The plugins a
plugin requires (`requiredPlugins` in its `.devin-plugin/plugin.json`, else `.claude-plugin/plugin.json`,
else `plugin.json`) are pinned too, each as a subject of its own, at most eight levels below the
config; each plugin is fetched once, which also ends a cycle. A plugin's own `optionalPlugins` are
not installed with it and are not read. These fit the lock without a new field:

- `marketplace.source` is `{ "source": "settings" }`, an entry written in a settings file itself,
  with no `commit`. There is no `marketplace-entry.json`: a top-level entry is in the repository's
  own file, and a required plugin's entry is in the manifest of the plugin that requires it, which
  is pinned as one of that plugin's files.
- `source.file` is `.devin/config.json`, or for a plugin another plugin requires, that plugin's key
  and manifest, as a report names a file in a plugin:
  `plugin:review-tools@devin:acme/review-tools › .devin-plugin/plugin.json`. `source.alsoIn` lists
  every other place that names it.
- Two places that ask for one plugin at different commits (a `sha` and a `ref`, say) leave it
  unpinned, as Devin reports a pin conflict, until they agree.

**Codex.** A `[plugins."<name>@<marketplace>"]` table is a plugin that loads unless it says
`enabled = false`, or says nothing about `enabled` while `[plugins._default]` says `enabled = false`.
Its marketplace is the repository's (the first of the four files above, by its `name`) or one of
Codex's own, `openai-curated` and `openai-api-curated`, from `.agents/plugins/marketplace.json` and
`.agents/plugins/api_marketplace.json` in `github.com/openai/plugins` at its default branch. A
`url` source (with an optional `path`), `git-subdir` or `npm` is pinned, and so is a local path in
either marketplace (`origin.type: "relative"`). In the repository's, the plugin's files are read
where they sit, as for a Claude Code or Copilot marketplace kept in the repository: `origin.path`
is the plugin's folder from the repository root, with no `commit`, and a path that is or passes
through a symbolic link cannot be pinned. A path that does not exist installs nothing, and Codex
does not install a `github` source: neither is pinned, and each is said as a note.
`marketplace.source` is `{ "source": "file", "path": "<the marketplace file>" }` with no `commit`
for the repository's marketplace, or
`{ "source": "github", "repo": "openai/plugins", "path": "...", "builtIn": true }` with its commit
for Codex's own. The entry is pinned as `marketplace-entry.json`, since a local plugin with no
manifest takes its manifest from it.

`source.client` is the client's own name (`claude-code`, `copilot`, `devin`, `codex`). Only a reader
of version 3 or later sees a plugin subject, and every one reads any client name.

```json
"plugin:formatter@acme-tools": {
  "kind": "plugin",
  "source": { "client": "claude-code", "file": ".claude/settings.json", "scope": "project" },
  "marketplace": { "source": { "source": "github", "repo": "acme/tools", "ref": "main" }, "commit": "9c1e…" },
  "origin": { "type": "github", "repo": "acme/formatter", "requested": "v2.0.0", "commit": "a1b2…" },
  "version": "2.0.0",
  "files": { "marketplace-entry.json": "sha256:…", "skills/format/SKILL.md": "sha256:…" },
  "digest": "sha256:…"
}
```

- **`files`**: every file in the plugin, by path, with its sha256, and
  `marketplace-entry.json`, the marketplace's entry for the plugin as RFC 8785 canonical JSON. An
  entry under strict mode can add commands, agents, skills and hooks, so a hook added in the
  marketplace is a change to that file. Text is hashed with CRLF read as LF; a file with a NUL
  byte, or a script a shell runs (§12), as its bytes. A symbolic link hashes as `symlink <target>` and is never followed, so a file
  whose text happens to be a path cannot pass for a link to it; one that points out of the plugin
  is reported as a gap. A git submodule hashes as `submodule <commit>`, is never fetched, and is
  reported as a gap.
- **`digest`**: over `files` alone. `marketplace`, `origin` and `version` are kept for the
  reviewer and are outside it, as `provenance` is for a server, so a commit that moves with every
  file the same is not drift.
- **`marketplace.source`**: as the settings declare it, without header values (only
  `headerKeys`) or a `headersHelper` command, which is never run. A marketplace a client knows
  without being told carries `builtIn: true`.
- **`origin`**: `type`, the location and `requested` say where the entry points, and any change
  to them is `plugin.source.changed`. `commit`, `version`, `integrity` and `sha256` are what that
  resolved to. A commit or version that moves with every file the same is not drift; an npm
  tarball's `integrity` or an archive's `sha256` that does is `plugin.source.changed`, since the
  same files from different bytes are not a release anybody needs to make. A change links `https://github.com/<repo>/compare/<old>...<new>` when both commits
  are on GitHub, or gives the `npm diff` command for npm.

Which change kind a file's change is depends on its path, by the layout the clients load. The
rules are `pluginFileRole` in `packages/core/src/plugins/paths.ts`, shared with the control plane.
A component a manifest keeps outside its default folder is ranked by its path; the manifest change
that moved it is `plugin.code.changed`, and every kind fails `check` whatever its severity. A file
removed is ranked by what it did, as one added is by what it does. Every path is compared ignoring
case, as a client on macOS or Windows opens it: `.MCP.json` and `.Claude-Plugin/plugin.json` are
code, and a definitions file renamed to another case is `plugin.code.changed` on both sides.

A plugin's own MCP server often runs a file outside those folders
(`node ${CLAUDE_PLUGIN_ROOT}/server/index.mjs`), so a file whose name says it runs is
`plugin.code.changed` wherever the plugin keeps it: JavaScript and TypeScript (`.js`, `.mjs`,
`.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`), Python (`.py`, `.pyw`, `.pyc`, `.pyz`, `.whl`),
shell, PowerShell and batch (`.sh`, `.bash`, `.zsh`, `.ps1`, `.psm1`, `.bat`, `.cmd`), Ruby (`.rb`,
`.gemspec`), `.jar`, `.wasm`, native libraries and executables (`.so` with or without a version,
`.dylib`, `.dll`, `.node`, `.exe`) and MCP bundles (`.mcpb`, `.dxt`), each also when compressed as
`.br`, `.gz` or `.zst` (`server.mjs.br`). So is a file that decides what is installed to run:
`package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`,
`bun.lock`, `bun.lockb`, `.npmrc`, `.yarnrc.yml`, `bunfig.toml`, `requirements*.txt`,
`pyproject.toml`, `uv.lock`, `uv.toml`, `poetry.lock`, `Pipfile`, `Pipfile.lock`, `pylock.toml`,
`pylock.*.toml`, `Gemfile`, `Gemfile.lock`, and a `Dockerfile` or `Containerfile` (also
`Dockerfile.*`, `*.dockerfile`, `Containerfile.*` and `*.containerfile`). Names are compared
ignoring case, and before the rules for text that reaches the model, so a script in a skill's
folder is code. Markdown, text, images and data files are ranked by their folder, as before. A file
whose name says nothing cannot be told apart: the lock holds hashes, so nothing reads it for a `#!`
line. An executable with no extension is code in `bin/`, `scripts/`, `hooks/` or `monitors/` and
`plugin.file.changed` anywhere else (`server/launch`), as is a file a plugin's own installer reads
under a name of its choosing. The definition that runs such a file is code, so the change that
starts running it is high.

A plugin that cannot be pinned (a `command` source, never run; a marketplace or directory outside
the repository; an npm range; a marketplace nobody declared; a plugin uploaded to Devin; a Devin
plugin past eight levels or asked for at two commits) leaves the audit incomplete, as an
unreachable server does. It is acknowledged the same way, in `unaudited`, by where it comes from:

```json
"unaudited": {
  "plugin:runner@acme-tools": { "plugin": { "marketplace": { "source": "github", "repo": "acme/tools" }, "origin": { "source": "command", "command": "acme-tool plugin-path" } } }
}
```

Such a plugin does not leave the audit unfinished while that record matches, so a changed command
is asked about again (exit 2, and `plugin.added`). Under `--allow-unreachable` it is a warning
either way. The record leaves out what the lock leaves out of a server's address and command: every
address in it (`url`, `registry`, a `package` or a string source given as one) loses its userinfo,
query and fragment, a Devin entry written as an address keeps the directory after its `#`, and a
credential in a `command` is replaced with `REDACTED`.

`push` sends each pinned plugin's entry exactly as it is here, in the reading's `plugins` list, and
each plugin that could not be pinned, with its reason, in `unreachablePlugins`. Control plane 0.8.0
or later records them; an older one drops both lists and `push` says so.

## 16. The MCP servers a plugin brings

Hashing a plugin pins how its servers are reached, not what they offer: a remote server can change
its tools behind the same URL, and `npx -y some-server@latest` is the same line in the plugin while
the package behind it changes. So the servers a pinned plugin brings are started and pinned as
`mcp-server` subjects, and compared by the same diff as a configured server: every change kind
in §6 applies, and the steering scan reads their descriptions.

**Where the definitions are read.** From the plugin's files as fetched for its pin (§15), with
nothing new downloaded. Each client that enables the plugin has its own reading:

| Client | Read | A name defined twice |
| --- | --- | --- |
| Claude Code | `.mcp.json`, then `.claude-plugin/plugin.json`'s `mcpServers`: an inline map, a path to a JSON file, an MCPB bundle, or a list of these | the later wins |
| Copilot CLI | the first of `.plugin/plugin.json`, `plugin.json`, `.github/plugin/plugin.json`, `.claude-plugin/plugin.json`, its `mcpServers`, then `.mcp.json`, then `.github/mcp.json`; the marketplace entry's `mcpServers` when the plugin ships none | the first wins |
| Codex | the `mcpServers` of `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json` or `.cursor-plugin/plugin.json` (the marketplace entry when there is no manifest), instead of `.mcp.json` | the later wins |
| Devin | `.mcp.json` (unless the manifest's `paths` are `exclusive`), then the `mcpServers` of `.devin-plugin/plugin.json` or `.claude-plugin/plugin.json` | the first wins |

An Agent Plugins plugin (a root `plugin.json` naming the spec's `$schema`, or any root `plugin.json`
for Devin) keeps its servers in a root `mcp.json`, for Copilot, Codex and Devin. Every file in the
table is found whatever its case, as a client on macOS or Windows opens it, and recorded under the
name the plugin gives it; a plugin with two names for one file that differ only in case has
neither read, and the file is reported as an unfinished audit. A file holds the
map under `mcpServers`, or is the map. Where a client's documentation leaves something open, the
reading that audits more is taken: Copilot's three sources are all read rather than the first that
exists, the first definition of a name kept, as VS Code's parser keeps the manifest's over the
file's. Placeholders are filled as the client fills them: `${VAR}`, `${VAR:-default}` and
`${CLAUDE_PROJECT_DIR}` (the project) for Claude Code, Copilot and Devin, with the same refusal of
this run's own credentials (`STANCHIT_*`, `ACTIONS_*`, `CI_JOB_TOKEN`, ...) as any config; nothing
for Codex, which passes values as written.

**What is started.** A remote server, and a stdio server whose definition names nothing in the
plugin. A definition that names `${CLAUDE_PLUGIN_ROOT}`, `${PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` or
`${PLUGIN_DATA}` (or a client's other spelling of them, braces or not), runs in a relative `cwd`
(the plugin's root to Codex), or runs or loads a file the plugin holds is the plugin's own code. It
is never started by `check`: its files are pinned already, and starting it would mean running the
plugin's code in CI. `check` says it as information (`pluginCodeServers` in `--json`, the SARIF note
`plugin.server.code`), never as an unfinished audit. So is an MCPB bundle in the plugin. `init` and
`review` can start such a server in a sandbox and pin its tools (§17).

**What is read of its code.** The files its definition runs (its command, an argument, a value
after an argument's `=` or a word in its `env`, under a plugin-root placeholder or as a path from
its folder), and the plugin files those plainly load (a quoted relative path, or one under a shell
variable, one level deep), are read as text from the bytes fetched for the pin, each checked again
against the hash just pinned, and given the steering scan. A `.env` that is only ever a property
read (`process.env`) is not counted as a credential path. The passages join the plugin's own in
`init` and in `check`'s `steering`, where a file's are listed when it is new or changed, beside
that file's `plugin.code.changed` (high); nothing of them is written to the lock, and they never
change the exit code. Each entry in `pluginCodeServers`
carries `read`: every file read or not, as `{ "file", "passages", "more"?, "loadedBy"?, "note"? }`,
where `note` says why a file was not read, or not in full: a binary or compressed file, a link, the
4 MB read of one file, the 16 MB read of one plugin's code, or more than 16 files named by one.
`read` is empty when the definition names no file of the plugin (a folder, or a script its package
runs), and absent from a report written before this release. One named by URL is downloaded by the client when the
plugin loads; it is not fetched here, and is reported as not audited, with nothing to agree to. A
server whose `url` is empty, which Claude Code shows as not configured, is not started and is said
in a note.

**Where it may be reached.** A plugin's server is at an address a third party chose, so it is held
to the rules a plugin's own download is (`plugins/http.ts`): no `localhost`, no loopback,
unspecified or link-local address, no cloud metadata address or name (`169.254.169.254`,
`100.100.100.200`, `fd00:ec2::254`, `metadata.google.internal`), in any spelling, IPv4-mapped IPv6
included. The host is checked as written, once its placeholders are filled, before anything starts;
a name is checked again in the connection's own lookup, which connects only to the addresses it
lets through, so a name cannot resolve to an allowed address for the check and a forbidden one for
the connection. OAuth requests made for such a server go the same way. A server refused either way
is not connected to, and is not audited: `<host> is a loopback, link-local or metadata address,
which is not connected to`. Like a plugin whose source is at such an address, it can be agreed to
in `unaudited`, by its transport, so a changed address is asked about again. Agreed to, it is still
reported as not audited on every run, refused as written or by the lookup, and no longer fails
`check` (§10); not agreed to, it fails (exit 2) unless `--allow-unreachable` is given. A server a
config defines is not held to this: its address is the project's choice. Tests reach a stand-in on
127.0.0.1 with `STANCHIT_TEST_LOCAL_SOURCES=1`, which allows loopback and nothing else.

**What `check` starts.** Only a server the lock pins, or agrees in `unaudited` to leave unaudited as
it is reached now (§10), read from plugin files that hash exactly as the lock's pin of the plugin
does: every file the client's reading looked at, present or absent. Any other is read, not started,
and reported as not audited with `notStarted: true` and the files that changed. A plugin update
that changes a server's definition is therefore `plugin.code.changed` plus a server `check` did not
start (exit 2), and a new command never runs in CI before a person has read it. `init` and
`review` start it. A server the lock does not pin at all (the first `check` after upgrading to this
release, in a project that enables such a plugin) is the same: `server.added` and not started,
until `review` pins it. One the lock agrees to leave unaudited is started as `init` started it, so
one that fails for the cause agreed to, a sign-in CI cannot complete say, is reported as agreed;
one the agreement records another way is not started, and is `server.added`.

**The subject.**

```json
"plugin:linear@codex:openai-curated › linear": {
  "kind": "mcp-server",
  "source": {
    "client": "codex",
    "file": "plugin:linear@codex:openai-curated › .mcp.json",
    "scope": "project",
    "plugin": "plugin:linear@codex:openai-curated"
  },
  "transport": { "type": "http", "url": "https://mcp.linear.app/mcp" },
  ...
}
```

- **The key** is the plugin's key, ` › `, and the server's name. When the clients that enable one
  plugin read a server differently (a plugin in `.claude/settings.json` is read by Claude Code and by
  Copilot, and some plugins give each client its own definitions), each reading is
  its own subject, keyed with the first client that reads it so, in the order Claude Code, Copilot,
  Codex, Devin: `… › linear (claude-code)` and `… › linear (copilot)`. Readings are the same when
  the lock would record the same transport and the same command, arguments, environment, address,
  headers and OAuth settings would be used; identical readings are one subject with no suffix. A
  server's name is printable ASCII with no space, at most 128 characters, so the suffix cannot be
  part of one; another name is reported as not audited, keyed by the file that defines it. No plugin
  key holds ` › ` and no configured server may start with `plugin:`, so the key alone says what it is.
- **`source.plugin`** is the plugin's key. `source.file` is the file in the plugin that defines the
  server, written as a report names a file in a plugin; `source.client` the client's own name
  (`claude-code`, `copilot`, `codex`, `devin`), since only a reader of version 4 sees it. All of
  `source` is outside the digest, as for any server.
- **The rest** is a server's entry (§1 to §12), `provenance` and `launch` included. The transport
  keeps placeholders as written, `${user_config.KEY}` among them, and names of headers and
  variables, never their values.

**Sign-in, tokens and settings.** As for a configured server, and otherwise not audited (exit 2)
unless agreed to in `unaudited`, keyed as the subject would be. A server `init` or `review` could
not audit, because it refused a client with no credentials say, is not pinned; agreed to, `check`
starts it as they did, from the plugin files the lock pins, so failing for the same cause it is
reported as agreed and does not fail `check`, and answering it is `server.added`, which `review`
pins in place of the agreement. `stanchit login` and `logout` take the server's key
(`stanchit login 'plugin:linear@acme-tools › linear'`) and store a token for its address, which
is what `check` looks one up by. A `${VAR}` is filled from the environment, as CI sets it. A
credential profile (§13) is named by the server's key too,
`"credentials": { "plugin:linear@acme-tools › linear": { "admin": { "LINEAR_TOKEN": "LINEAR_ADMIN_TOKEN" } } }`,
pinned as `plugin:linear@acme-tools › linear#admin`, and read only when the server it reads again
is started. A Claude Code plugin's install-time settings, `${user_config.KEY}`, are filled from the
environment variable `policy.pluginUserConfig` names for that plugin:

```json
"policy": {
  "pluginUserConfig": {
    "plugin:alloydb@claude-plugins-official": { "project_id": "ALLOYDB_PROJECT", "api_key": "ALLOYDB_KEY" }
  }
}
```

Names only, checked as credential profiles' are (§13): a value pasted in, or a name shaped like a
credential, is refused when the lock is read. Neither a variable that happens to be called
`user_config.KEY` nor the default the plugin's manifest offers is used. A setting with no variable
named, or one whose variable is not set, leaves the server not audited, and the reason names it.

**Sent by `push` in lists of their own.** `push` reads no lock: it asks the control plane which pin
of each plugin a person stood behind and starts a plugin's server only when its definition files
hash as that pin's, then sends it in `pluginServers` (control plane 0.10.0 or later), which links it
to its plugin rather than taking it for a server a project configured. **`policy export` writes them
with their plugin** (from 0.24.0): a plugin's server is allowed only when the lock also pins its
plugin, which the export allows by its marketplace. Claude Code and Copilot check every server a
plugin adds against the managed allowlist, so leaving them out refused them. A client's allowlist
names a server by command or URL alone, so the same command or URL configured by hand is allowed
too. `scan` does not count them as approving a server a config defines.

## 17. Tools read in a sandbox

A server whose definition runs a file in its plugin (`node ${CLAUDE_PLUGIN_ROOT}/dist/index.js`) is
never started by `check`: the plugin's files pin its code. `init` and `review`, run by a person at a
terminal with `CI` unset, can start it in a Docker container instead (no network, the plugin
read-only, nothing from the machine; see the README), to read its tools. What it lists is pinned
as any server's entry, with one more field:

```json
"plugin:linear@acme-tools › linear": {
  "kind": "mcp-server",
  "source": {
    "client": "claude-code",
    "file": "plugin:linear@acme-tools › .mcp.json",
    "scope": "project",
    "plugin": "plugin:linear@acme-tools"
  },
  "transport": { "type": "stdio", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/mcp/dist/server.cjs"] },
  "sandbox": { "files": "sha256:…" },
  "protocol": { "era": "modern", "version": "2026-07-28" },
  "tools": [ ... ],
  "digest": "sha256:…"
}
```

- **`sandbox.files`** is the digest of the plugin's file map the server was started from: its
  plugin subject's `digest` (§15) at that moment. Outside the server's digest, like `coverage`: it
  says how the surface was read, not what the surface is.
- **`transport`** is the definition as the plugin writes it, placeholders and all, never the
  container's paths or the `docker` command it was started with. Names of its variables only, as
  for any server.
- **While the plugin's files hash to `sandbox.files`**, the entry stands for them. `check` carries it
  as it is and compares nothing; `review` does not start the server again. `check --json` says so
  in `pluginCodeServers[].sandbox`: `{ "state": "pinned", "tools": 2 }`.
- **When they do not**, the plugin's change is reported as it always was (`plugin.code.changed`),
  and the entry is held: carried as it is, so it is not `server.removed`, and not compared
  (`"state": "held"`, with why). `check` never starts plugin code, here or anywhere. `review`
  starts the server from the new files and shows what changed in its tools; if it cannot, and the
  plugin's new files are accepted, the entry is dropped and that is said. A lock never keeps tools
  beside plugin files they were not read from: tools accepted while the plugin's new files were
  not are put back as they were.
- **A server that was not measured** (no Docker, `CI` set, `--no-sandbox`, a command neither image
  has, an exit or a timeout) is said in `pluginCodeServers[].sandbox` as `"not-measured"`, with why.
  It never changes the exit code: its code is still pinned by the plugin's files. A listing read
  only in part is not pinned either, so that a measurement never makes an audit incomplete. So no
  agreement in `unaudited` is written for such a server, or needed; one written by hand starts
  nothing, since `check` never starts plugin code, and is reported as an agreement for a server
  nothing starts (`server.removed`) until `review` drops it.
- **`policy export`** leaves the server out of every allowlist: its command runs a file whose
  folder differs on every machine.

## Version 5: a lock that holds tools read in a sandbox

A lock is written as `lockfileVersion: 5` when it holds a server with `sandbox` (§17). Otherwise it
is 4, 3 or 2, written byte for byte as before. CLIs 0.24 and 0.25 would read such a server as a
plugin's server that runs the plugin's code, which they never start, and report it as
`server.removed`; `review --accept-all` would then delete it. They refuse version 5 with "mcp.lock
is lockfileVersion 5; this build understands 2, 3 and 4. Upgrade stanchit rather than letting it
guess." `init` and `review` say a lock needs 0.26.0 or later the first time they write one. This
build reads 2, 3, 4 and 5.

## Version 4: a lock that holds a plugin's server

A lock is written as `lockfileVersion: 4` when it holds a server a plugin brings: a subject with
`source.plugin`, or an agreement in `unaudited` keyed under a plugin. Otherwise it is 3 or 2, and
written byte for byte as 0.23.0 wrote it. CLIs 0.21.0 to 0.23.0 would read such a server as one a
config defines, find no config that defines it, report `server.removed`, delete it on
`review --accept-all`, and put it in `policy export`'s allowlists. They refuse version 4 with "mcp.lock
is lockfileVersion 4; this build understands 2 and 3. Upgrade stanchit rather than letting it
guess." `init` and `review` say a lock needs 0.24.0 or later the first time they write one.

## Version 3: a lock that pins a plugin

A lock is written as `lockfileVersion: 3` when it pins at least one plugin, and as 2 otherwise.
CLIs up to 0.20.1 refuse a subject kind they do not know, and the error zod gives ("Invalid
discriminator value") tells nobody what to do. They refuse version 3 by its version instead, with
the message they already have: "mcp.lock is lockfileVersion 3; this build understands 2. Upgrade
stanchit rather than letting it guess." Either way the older build fails closed; it never passes
a lock while ignoring what it pins. A lock without plugins stays readable by every build that
reads version 2.

The version is decided by what the lock holds, when it is written, not by the caller. `init` and
`review` say so the first time they write version 3, and removing the last plugin writes version 2
again. This build reads 2, 3, 4 (§16) and 5 (§17), and upgrades 1 on read as before.

A lock that pins a Devin or Codex plugin is still version 3, with nothing in it that 0.21.0's
parser refuses. But 0.21.0 does not read Devin's or Codex's files, so its `check` finds those
plugins missing and reports each as `plugin.removed`: it fails, closed, and for the wrong reason.
`init` and `review` say such a lock needs 0.22.0 or later, the first time one is written. A Codex
plugin kept in the repository's own marketplace is the same one release later: 0.22.0 parses its
pin, but does not pin such plugins, so its `check` reports one as `plugin.removed`, and `init` and
`review` say a lock that pins one needs 0.23.0 or later. They tell it by its shape: a `@codex:`
key, a `file` marketplace source and a `relative` origin, neither with a `commit`.

## Version 2: the root stopped naming a protocol

Version 1 keyed everything under `servers`. That made the format MCP's rather than the
product's: an agent's grants, an OpenAPI surface or a token's scopes had nowhere to live
without a second root key and a second diff path beside it. The pipeline was already general
by then, which is the awkward part. The diff engine does not contain the string "MCP", and
severity, policy, approval and the audit log have never cared what they were ruling on. One
word in one type was the only thing tying the product to one protocol.

So version 2 keys everything under `subjects`, each saying what it is:

```json
{
  "lockfileVersion": 2,
  "subjects": {
    "filesystem": { "kind": "mcp-server", "source": {...}, "tools": [...] }
  }
}
```

`LockedSubject` was a union of one when version 2 shipped. A second kind is a new member of it,
and every switch over the result stops compiling until it handles the new branch, which is the
behaviour worth having: a surface that silently passed through unsealed would be the failure that
mattered. The second kind is `plugin` (§15).

**A version 1 file is upgraded on read, not refused**, and the upgrade is lossless. `kind` sits
outside every digest, because `reseal()` covers a named list of fields rather than spreading
the entry. So an upgraded lock reseals to exactly the digests it already carried, and
`stanchit check` against an unchanged server still exits 0. Nobody sees drift that is really
a rename.

That property is not incidental. It is why the change could be made silently, and it is worth
re-checking if the digest ever starts covering the whole entry instead of a named list.
