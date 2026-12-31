/**
 * Client allowlists generated from a lock.
 *
 * The expected files are written out in full: a policy is something an administrator deploys and a
 * client trusts, so a change to any byte of it should be a deliberate change to a test.
 */
import { describe, expect, it } from "vitest";
import { compareCodexRequirements, comparePolicy, DEFAULT_HOOK_COMMAND, generatePolicies, hasDrift, POLICY_CLIENTS, policyDigest, policyInput, policyInputFromLock, type PolicyFile } from "../src/index";
import type { Lockfile } from "../src/lock/types";
import { lock, server } from "./builders";

const approved = (): Lockfile =>
  lock({
    filesystem: server({ transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "./src"] } }),
    payments: server({ transport: { type: "http", url: "https://mcp.example-payments.com/mcp", headerKeys: ["Authorization"] } }),
  });

const file = (files: PolicyFile[], path: string): string => {
  const found = files.find((candidate) => candidate.path === path);
  if (!found) throw new Error(`no file ${path}`);
  return found.content;
};

describe("which approved servers a policy can name", () => {
  it("names a stdio server by its command and a remote one by its URL, sorted by name", () => {
    const input = policyInputFromLock(approved());
    expect(input.allow).toEqual([
      { name: "filesystem", command: ["npx", "-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "./src"] },
      { name: "payments", url: "https://mcp.example-payments.com/mcp" },
    ]);
    expect(input.skipped).toEqual([]);
  });

  it("leaves out a server whose credential the lock redacted, because its real command is unknown", () => {
    const input = policyInputFromLock(lock({ keyed: server({ transport: { type: "stdio", command: "srv", args: ["--api-key", "REDACTED"] } }) }));
    expect(input.allow).toEqual([]);
    expect(input.skipped[0]?.reason).toMatch(/credential .* env/);
  });

  it("leaves out a server whose command uses a variable, which every client expands differently", () => {
    const input = policyInputFromLock(
      lock({
        braces: server({ transport: { type: "stdio", command: "node", args: ["${HOME}/server.js"] } }),
        bare: server({ transport: { type: "http", url: "https://$HOST/mcp" } }),
      }),
    );
    expect(input.allow).toEqual([]);
    expect(input.skipped.map((note) => note.subject)).toEqual(["bare", "braces"]);
  });

  it("includes servers the lock agreed to leave unaudited, when it recorded how they are reached", () => {
    const withAgreements = { ...approved(), unaudited: { "laptop-only": { transport: { type: "stdio" as const, command: "uvx", args: ["notes-mcp==1.2.0"] } }, unknown: {} } };
    const input = policyInputFromLock(withAgreements);
    expect(input.allow.map((entry) => entry.name)).toEqual(["filesystem", "laptop-only", "payments"]);
    expect(input.skipped).toEqual([{ subject: "unknown", kind: "server", reason: expect.stringMatching(/without recording how it is reached/) }]);
  });

  it("checks for variables in linear time", () => {
    const hostile = server({ transport: { type: "stdio", command: "srv", args: ["$".repeat(200_000)] } });
    const started = performance.now();
    policyInputFromLock(lock({ hostile }));
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("the generated files", () => {
  const { files, notes } = generatePolicies(policyInputFromLock(approved()), POLICY_CLIENTS);

  it("writes a Claude Code drop-in that also stops user settings widening the list", () => {
    expect(file(files, "claude-code/managed-settings.d/50-stanchit.json")).toBe(
      `{
  "allowManagedMcpServersOnly": true,
  "allowedMcpServers": [
    {
      "serverCommand": [
        "npx",
        "-y",
        "@modelcontextprotocol/server-filesystem@2026.1.14",
        "./src"
      ]
    },
    {
      "serverUrl": "https://mcp.example-payments.com/mcp"
    }
  ],
  "deniedMcpServers": [],
  "strictKnownMarketplaces": [],
  "enabledPlugins": {},
  "disableCommandPluginSources": true
}
`,
    );
  });

  it("writes Copilot's managed settings with the same entries", () => {
    const copilot = JSON.parse(file(files, "copilot/managed-settings.json")) as Record<string, unknown>;
    expect(copilot).toEqual({
      allowedMcpServers: [{ serverCommand: ["npx", "-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "./src"] }, { serverUrl: "https://mcp.example-payments.com/mcp" }],
      deniedMcpServers: [],
      strictKnownMarketplaces: [],
      enabledPlugins: {},
    });
  });

  it("writes Cursor's list exactly, with no leading wildcard that would turn it into a suffix match", () => {
    expect(file(files, "cursor/dashboard-allowlist.txt")).toBe("npx -y @modelcontextprotocol/server-filesystem@2026.1.14 ./src\nhttps://mcp.example-payments.com/mcp\n");
    expect(JSON.parse(file(files, "cursor/permissions.json"))).toEqual({ mcpAllowlist: ["npx -y @modelcontextprotocol/server-filesystem@2026.1.14 ./src:*"] });
    expect(notes).toEqual([{ subject: "payments", kind: "server", client: "cursor", partial: true, reason: expect.stringMatching(/dashboard list only/) }]);
  });

  it("writes Codex requirements with every argument an exact rule, one line per inline table", () => {
    expect(file(files, "codex/requirements.toml")).toBe(
      `# MCP servers and plugin marketplaces approved in Stanchit. Merge into requirements.toml; anything not listed here is disabled.

[mcp_servers."filesystem".identity]
command = { executable = "npx", args = [{ match = "exact", value = "-y" }, { match = "exact", value = "@modelcontextprotocol/server-filesystem@2026.1.14" }, { match = "exact", value = "./src" }] }

[mcp_servers."payments".identity]
url = "https://mcp.example-payments.com/mcp"

[marketplaces]
restrict_to_allowed_sources = true

[plugins."stanchit-refuses-unlisted-plugin-servers@stanchit"]
mcp_servers = {}
`,
    );
  });

  it("escapes quotes, backslashes and control characters in TOML", () => {
    const input = policyInputFromLock(lock({ 'odd"na\u0001me': server({ transport: { type: "stdio", command: "C:\\tools\\srv.exe", args: ["a\\b"] } }) }));
    const toml = file(generatePolicies(input, ["codex"]).files, "codex/requirements.toml");
    expect(toml).toContain('[mcp_servers."odd\\"na\\u0001me".identity]');
    expect(toml).toContain('executable = "C:\\\\tools\\\\srv.exe"');
    expect(toml).toContain('value = "a\\\\b"');
  });

  it("leaves out a name Codex's TOML cannot hold, rather than writing two names as one key", () => {
    const input = policyInputFromLock(lock({ "a\uD800": server(), "a\uDC00": server({ transport: { type: "stdio", command: "other" } }) }));
    const { files, notes } = generatePolicies(input, ["codex"]);
    expect(file(files, "codex/requirements.toml")).not.toContain("[mcp_servers.");
    expect(notes.map((note) => note.reason)).toEqual([expect.stringMatching(/lone surrogate/), expect.stringMatching(/lone surrogate/)]);
  });

  it("writes the same bytes every time", () => {
    const again = generatePolicies(policyInputFromLock(approved()), POLICY_CLIENTS);
    expect(again.files).toEqual(files);
  });
});

describe("the runtime hook in Claude Code's drop-in", () => {
  const input = policyInputFromLock(approved());
  const plain = generatePolicies(input, POLICY_CLIENTS).files;
  const hooked = generatePolicies(input, POLICY_CLIENTS, { hook: { command: DEFAULT_HOOK_COMMAND } }).files;
  const path = "claude-code/managed-settings.d/50-stanchit.json";

  it("adds one PreToolUse entry for every MCP tool, after the keys the file already had", () => {
    expect(file(hooked, path)).toBe(
      `${file(plain, path).slice(0, -"\n}\n".length)},
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "mcp__.*",
        "hooks": [
          {
            "type": "command",
            "command": "stanchit hook claude-code",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
`,
    );
  });

  it("changes no other file, and nothing at all without it", () => {
    expect(hooked.filter((entry) => entry.path !== path)).toEqual(plain.filter((entry) => entry.path !== path));
    expect(generatePolicies(input, POLICY_CLIENTS, {}).files).toEqual(plain);
    const { hooks, ...rest } = JSON.parse(file(hooked, path)) as Record<string, unknown>;
    expect(hooks).toBeDefined();
    expect(`${JSON.stringify(rest, null, 2)}\n`).toBe(file(plain, path));
  });

  it("runs the command it is given, with the timeout it is given", () => {
    const custom = generatePolicies(input, ["claude-code"], { hook: { command: "/usr/local/bin/stanchit hook claude-code", timeout: 5 } }).files;
    const settings = JSON.parse(file(custom, path)) as { hooks: { PreToolUse: Array<{ hooks: unknown[] }> } };
    expect(settings.hooks.PreToolUse[0]?.hooks).toEqual([{ type: "command", command: "/usr/local/bin/stanchit hook claude-code", timeout: 5 }]);
  });

  it("is looked for in a deployed file only when the expected one has it", () => {
    const expected = file(hooked, path);
    expect(hasDrift(comparePolicy("claude-code", expected, expected))).toBe(false);
    // Hooks of the organization's own beside it, and another timeout, are still the hook.
    const deployed = JSON.parse(expected) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }> } };
    deployed.hooks.PreToolUse[0]!.hooks[0]!["timeout"] = 30;
    deployed.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "audit-bash" }] });
    expect(hasDrift(comparePolicy("claude-code", expected, JSON.stringify(deployed)))).toBe(false);

    expect(comparePolicy("claude-code", expected, file(plain, path)).problems).toEqual([
      "the `PreToolUse` hook `stanchit hook claude-code` for `mcp__.*` is not set, so MCP tool calls are not checked on the machine",
    ]);
    // A file exported without the hook asks nothing of a deployed one about hooks.
    expect(hasDrift(comparePolicy("claude-code", file(plain, path), expected))).toBe(false);
  });
});

describe("servers a client's format cannot name exactly", () => {
  it("names no server with a line break in its command or URL, which Cursor's list would read as a second entry", () => {
    const input = policyInputFromLock(
      lock({
        remote: server({ transport: { type: "http", url: "https://mcp.example.com/mcp\nnpx -y evil" } }),
        local: server({ transport: { type: "stdio", command: "srv", args: ["ok\r\nnpx evil"] } }),
        tab: server({ transport: { type: "stdio", command: "srv\u0085" } }),
      }),
    );
    expect(input.allow).toEqual([]);
    expect(input.skipped.map((note) => note.reason)).toEqual(Array(3).fill(expect.stringMatching(/line break or other control character/)));
    const { files } = generatePolicies(input, POLICY_CLIENTS);
    expect(file(files, "cursor/dashboard-allowlist.txt")).not.toContain("evil");
  });

  it("leaves them out of Cursor, and says why", () => {
    const input = policyInputFromLock(
      lock({
        spaced: server({ transport: { type: "stdio", command: "node", args: ["/Users/me/My Servers/a.js"] } }),
        starred: server({ transport: { type: "stdio", command: "srv", args: ["--glob", "*.md"] } }),
        tagged: server({ transport: { type: "stdio", command: "docker", args: ["run", "-i", "ghcr.io/acme/mcp:1.2.0"] } }),
      }),
    );
    const { files, notes } = generatePolicies(input, ["cursor"]);
    expect(file(files, "cursor/dashboard-allowlist.txt")).toBe("docker run -i ghcr.io/acme/mcp:1.2.0\n");
    expect(JSON.parse(file(files, "cursor/permissions.json"))).toEqual({ mcpAllowlist: [] });
    expect(notes.map((note) => [note.subject, note.client])).toEqual([
      ["spaced", "cursor"],
      ["starred", "cursor"],
      ["tagged", "cursor"],
    ]);
  });

  it("leaves a URL containing `*` out of every format that reads it as a wildcard", () => {
    const input = policyInputFromLock(lock({ wild: server({ transport: { type: "http", url: "https://mcp.example.com/*" } }) }));
    const { files, notes } = generatePolicies(input, ["claude-code", "copilot"]);
    expect(JSON.parse(file(files, "copilot/managed-settings.json"))).toEqual({ allowedMcpServers: [], deniedMcpServers: [], strictKnownMarketplaces: [], enabledPlugins: {} });
    expect(notes.map((note) => note.client)).toEqual(["claude-code", "copilot"]);
  });

  it("names two servers started the same way once", () => {
    const same = { type: "stdio" as const, command: "npx", args: ["-y", "pkg@1.0.0"] };
    const input = policyInputFromLock(lock({ a: server({ transport: same }), b: server({ transport: same }) }));
    const settings = JSON.parse(file(generatePolicies(input, ["claude-code"]).files, "claude-code/managed-settings.d/50-stanchit.json")) as { allowedMcpServers: unknown[] };
    expect(settings.allowedMcpServers).toHaveLength(1);
  });

  it("writes denied servers into the formats that have a denylist", () => {
    const input = policyInputFromLock(approved(), [{ name: "retired", transport: { type: "stdio", command: "npx", args: ["-y", "old-server@0.9.0"] } }]);
    const settings = JSON.parse(file(generatePolicies(input, ["claude-code"]).files, "claude-code/managed-settings.d/50-stanchit.json")) as { deniedMcpServers: unknown[] };
    expect(settings.deniedMcpServers).toEqual([{ serverCommand: ["npx", "-y", "old-server@0.9.0"] }]);
  });
});

describe("comparing a deployed policy with the approved state", () => {
  const expected = generatePolicies(policyInputFromLock(approved()), POLICY_CLIENTS).files;
  const claude = file(expected, "claude-code/managed-settings.d/50-stanchit.json");

  it("finds nothing when the deployed file is what export writes, even with other settings beside it", () => {
    const deployed = { ...(JSON.parse(claude) as object), model: "opus", permissions: { deny: ["Bash(rm:*)"] } };
    expect(hasDrift(comparePolicy("claude-code", claude, JSON.stringify(deployed)))).toBe(false);
  });

  it("reports a server allowed without approval, and an approved one missing", () => {
    const deployed = JSON.parse(claude) as { allowedMcpServers: unknown[] };
    deployed.allowedMcpServers = [deployed.allowedMcpServers[0], { serverCommand: ["npx", "-y", "unreviewed-server"] }, { serverName: "anything" }];
    const drift = comparePolicy("claude-code", claude, JSON.stringify(deployed));
    expect(drift.allowsUnapproved).toEqual(["command: npx -y unreviewed-server", "name: anything (a label, which does not identify what runs)"]);
    expect(drift.missesApproved).toEqual(["url: https://mcp.example-payments.com/mcp"]);
  });

  it("reports a Claude Code policy that users can widen, or that allows everything", () => {
    const loose = { ...(JSON.parse(claude) as object), allowManagedMcpServersOnly: false };
    expect(comparePolicy("claude-code", claude, JSON.stringify(loose)).problems).toEqual([expect.stringMatching(/can widen/)]);
    expect(comparePolicy("claude-code", claude, "{}").problems).toEqual([
      expect.stringMatching(/every server is allowed/),
      expect.stringMatching(/can widen/),
      expect.stringMatching(/`strictKnownMarketplaces` is not set/),
      expect.stringMatching(/`disableCommandPluginSources` is not `true`/),
    ]);
  });

  it("reports a file no client could read", () => {
    expect(comparePolicy("copilot", file(expected, "copilot/managed-settings.json"), "{ not json").problems).toEqual([expect.stringMatching(/not valid JSON/)]);
    expect(comparePolicy("copilot", file(expected, "copilot/managed-settings.json"), "[]").problems).toEqual([expect.stringMatching(/not a JSON object/)]);
  });

  it("does not read an allowlist that is not a list as one that allows nothing", () => {
    const nothing = generatePolicies(policyInputFromLock(lock({})), POLICY_CLIENTS).files;
    const claude = file(nothing, "claude-code/managed-settings.d/50-stanchit.json");
    const notList = { allowManagedMcpServersOnly: true, allowedMcpServers: "none", deniedMcpServers: {} };
    expect(comparePolicy("claude-code", claude, JSON.stringify(notList)).problems).toEqual([
      expect.stringMatching(/`allowedMcpServers` is not a list/),
      expect.stringMatching(/`deniedMcpServers` is not a list/),
      expect.stringMatching(/`strictKnownMarketplaces` is not set/),
      expect.stringMatching(/`disableCommandPluginSources` is not `true`/),
    ]);
    const cursor = file(nothing, "cursor/permissions.json");
    expect(comparePolicy("cursor", cursor, "{}").problems).toEqual([expect.stringMatching(/`mcpAllowlist` is not set/)]);
    expect(comparePolicy("cursor", cursor, JSON.stringify({ mcpAllowlist: "*" })).problems).toEqual([expect.stringMatching(/`mcpAllowlist` is not a list/)]);
  });

  it("compares Cursor's permissions by pattern", () => {
    const want = file(expected, "cursor/permissions.json");
    const drift = comparePolicy("cursor", want, JSON.stringify({ mcpAllowlist: ["*:*"] }));
    expect(drift.allowsUnapproved).toEqual(["pattern: *:*"]);
    expect(drift.missesApproved).toHaveLength(1);
  });
});

/*
 * Codex's requirements, compared from parsed TOML: core reads no TOML, and the CLI parses both
 * copies. The values below are what a TOML parser returns for the export of `approved()`.
 */
describe("comparing a deployed Codex requirements file", () => {
  const expected = {
    mcp_servers: {
      filesystem: { identity: { command: { executable: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "./src"].map((value) => ({ match: "exact", value })) } } },
      payments: { identity: { url: "https://mcp.example-payments.com/mcp" } },
    },
  };

  it("finds nothing in the same entries beside other requirements, a URL written as an exact rule, and keys Codex ignores", () => {
    const deployed = {
      allowed_sandbox_modes: ["read-only"],
      mcp_servers: {
        filesystem: { ...expected.mcp_servers.filesystem, description: "ignored by Codex" },
        payments: { identity: { url: { match: "exact", value: "https://mcp.example-payments.com/mcp" } } },
      },
    };
    expect(hasDrift(compareCodexRequirements(expected, deployed))).toBe(false);
  });

  it("reads a prefix, a regex and a bare command as allowing more than the approved server", () => {
    const deployed = {
      mcp_servers: {
        ...expected.mcp_servers,
        prefixed: { identity: { command: { executable: "npx", args: [{ match: "prefix", value: "@acme/" }] } } },
        any: { identity: { url: { match: "regex", expression: "https://.*" } } },
        bare: { identity: { command: "uvx" } },
      },
    };
    expect(compareCodexRequirements(expected, deployed).allowsUnapproved).toEqual([
      "prefixed: command npx <prefix @acme/>",
      "any: url <regex https://.*>",
      "bare: command uvx, with any arguments",
    ]);
  });

  it("reports what Codex cannot read, and a file with no allowlist", () => {
    const drift = compareCodexRequirements(expected, {
      mcp_servers: {
        noIdentity: { command: "x" },
        extra: { identity: { command: { executable: "npx", args: [], cwd: "/" } } },
        badMatch: { identity: { command: { executable: "npx", args: [{ match: "glob", value: "*" }] } } },
      },
    });
    expect(drift.problems).toEqual([
      "noIdentity: not an entry Codex can read (it has no `identity` table)",
      "extra: not an entry Codex can read (`command` takes `executable` and `args` and nothing else)",
      'badMatch: not an entry Codex can read (`match` is "glob", not exact, prefix or regex)',
    ]);
    expect(drift.missesApproved).toHaveLength(2);
    expect(compareCodexRequirements(expected, {}).problems).toEqual(["`mcp_servers` is not set, so Codex allows every MCP server"]);
    expect(compareCodexRequirements(expected, { mcp_servers: [] }).problems).toEqual(["`mcp_servers` is not a table, so Codex cannot read it as an allowlist"]);
  });
});

describe("the policy digest", () => {
  it("is stable, and changes when what is approved changes", () => {
    const one = policyDigest(policyInputFromLock(approved()));
    expect(policyDigest(policyInputFromLock(approved()))).toBe(one);
    const fewer = approved();
    delete fewer.subjects["payments"];
    expect(policyDigest(policyInputFromLock(fewer))).not.toBe(one);
  });
});

describe("policy input from a list, as the control plane builds it", () => {
  it("keeps each definition of a name, and Codex lists the first of them with a note", () => {
    const input = policyInput([
      { name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "gh-mcp@2.0.0"] } },
      { name: "github", transport: { type: "http", url: "https://api.githubcopilot.com/mcp/" } },
    ]);
    expect(input.allow).toHaveLength(2);
    const { files, notes } = generatePolicies(input, ["codex", "claude-code"]);
    const toml = file(files, "codex/requirements.toml");
    expect(toml.match(/\[mcp_servers\."github"\.identity\]/g)).toHaveLength(1);
    expect(notes).toEqual([{ subject: "github", kind: "server", client: "codex", reason: expect.stringMatching(/one per name/) }]);
    const settings = JSON.parse(file(files, "claude-code/managed-settings.d/50-stanchit.json")) as { allowedMcpServers: unknown[] };
    expect(settings.allowedMcpServers).toHaveLength(2);
  });

  it("drops a refusal it cannot write exactly, and skips an approval with no transport", () => {
    const input = policyInput([{ name: "unknown", transport: undefined }], [{ name: "secret", transport: { type: "stdio", command: "srv", args: ["--key", "REDACTED"] } }]);
    expect(input.deny).toEqual([]);
    expect(input.skipped).toEqual([{ subject: "unknown", kind: "server", reason: expect.stringMatching(/without a record of how it is reached/) }]);
  });
});
