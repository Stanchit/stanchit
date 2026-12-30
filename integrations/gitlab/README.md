# stanchit for GitLab CI/CD

Pins what your MCP servers declare in `mcp.lock`, and fails the pipeline when it changes. What
changed appears in the merge request's Code Quality widget, on every tier.

```yaml
include:
  - component: $CI_SERVER_FQDN/<group>/stanchit/check@0.38.0
    inputs:
      junit: true
```

Commit an `mcp.lock` first: `npx stanchit init` in your project.

| Input | Default | What it is |
| --- | --- | --- |
| `version` | `0.38.0` | The stanchit release to run, exact |
| `args` | | More arguments for `check`, such as `--allow-unreachable` or `--comment`, split on spaces |
| `junit` | `false` | Also writes a JUnit report for the merge request's test summary |
| `stage` | `test` | The stage the job runs in |
| `image` | Node 22, by digest | An image with Node 22 and npm |

`--comment` posts on the merge request, with `STANCHIT_GITLAB_TOKEN` set (`api` scope).

The job starts the servers your config names, so give it no secret you would not give them. The
[main README](https://github.com/Stanchit/stanchit#readme) has the rest.
