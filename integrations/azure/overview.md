# stanchit for Azure Pipelines

Pins what your MCP servers declare in `mcp.lock`, and fails the pipeline when it changes. What changed
appears in the run's Tests tab.

```yaml
steps:
  - task: StanchitCheck@0
    inputs:
      version: 0.39.0
```

Commit an `mcp.lock` first: `npx stanchit init` in your project.

| Input | Default | What it is |
| --- | --- | --- |
| `version` | `0.39.0` | The stanchit release to run, exact |
| `args` | | More arguments for `check`, such as `--allow-unreachable` or `--comment` |
| `junit` | `true` | Publishes the findings as test results |

The task starts the servers your config names. It takes the pipeline's own secrets and access token out
of their environment first. The [main README](https://github.com/Stanchit/stanchit#readme) has the rest.
