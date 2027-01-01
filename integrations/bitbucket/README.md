# Bitbucket Pipelines Pipe: stanchit check

Pins what your MCP servers declare in `mcp.lock`, and fails the step when it changes.

## YAML Definition

```yaml
- pipe: docker://stanchit/stanchit-pipe:0.38.0
```

## Variables

| Variable | Usage |
| --- | --- |
| `ARGS` | More arguments for `check`, such as `--allow-unreachable` or `--comment` |
| `JUNIT` | `"true"` writes `test-results/stanchit.xml`, which Bitbucket shows in the Tests tab |
| `STANCHIT_BITBUCKET_TOKEN` | For `ARGS: "--comment"`: comments on the pull request |
| `VERSION` | If set, has to be the release this image holds: another release is another tag |

## Details

stanchit is in the image, so nothing is fetched when the pipe runs, and nothing in your repository is
run as stanchit. It runs as uid 1000, not root. With `JUNIT: "true"`, make the folder it writes to
first:

```yaml
- step:
    script:
      - mkdir -p test-results && chmod 777 test-results
      - pipe: docker://stanchit/stanchit-pipe:0.38.0
        variables:
          JUNIT: "true"
```

## Prerequisites

An `mcp.lock` in the repository: `npx stanchit init`, then commit it. The image holds Node.js, so
servers started with `npx` or `node` run in it; one that needs Python or Docker does not.

## Support

[github.com/Stanchit/stanchit/issues](https://github.com/Stanchit/stanchit/issues)
