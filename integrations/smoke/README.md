# The first run on each platform

Two copies of one small project, in `fixtures/`: `clean`, whose server declares what its `mcp.lock` pins, and
`drifted`, whose server has gained a tool. An integration works when it passes the first and fails the
second, showing `tool.added` where its platform shows findings.

`pipelines/` holds one pipeline a platform, which does that with the integration as it is in the
repository it is pushed to, before anything is published. `node integrations/pack.mjs` puts each
where its platform looks for it.
