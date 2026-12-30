# stanchit Buildkite Plugin

Pins what your MCP servers declare in `mcp.lock`, and fails the step when it changes. An annotation on
the build says so, and the step's log says what changed.

## Example

```yml
steps:
  - label: "MCP servers"
    plugins:
      - Stanchit/stanchit#v0.38.0:
          junit: true
```

Commit an `mcp.lock` first: `npx stanchit init` in your project. The agent needs Node.js 22 and npm.

## Configuration

### `version` (optional, string)

The stanchit release to run, exact. The plugin's own release by default.

### `args` (optional, string)

More arguments for `check`, such as `--allow-unreachable` or `--comment`.

### `junit` (optional, boolean)

Uploads a JUnit report as an artifact, for Test Engine or the junit-annotate plugin.

## What the servers can reach

The step starts the servers your config names, as the agent's user, so give it no secret you would not
give them. The [main README](https://github.com/Stanchit/stanchit#readme) has the rest.
