# stanchit for CircleCI

Pins what your MCP servers declare in `mcp.lock`, and fails the job when it changes. What changed
appears in the job's Tests tab.

```yaml
version: 2.1
orbs:
  stanchit: stanchit/stanchit@0.38.0
workflows:
  audit:
    jobs:
      - stanchit/check
```

Commit an `mcp.lock` first: `npx stanchit init` in your project. `version` picks another stanchit
release and `args` hands `check` more arguments, split on spaces. An organization has to allow
uncertified orbs (Organization Settings, Security) to use a community one.

The job starts the servers your config names, so give it no secret you would not give them. The
[main README](https://github.com/Stanchit/stanchit#readme) has the rest.
