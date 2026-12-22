/**
 * A credential written into an address, as far as it reaches: the transport `mcp.lock` holds, the
 * launch record, and a failure reason.
 *
 * Found in an audit: a key in a URL path shorter than 32 characters (a package index's entitlement
 * token, a hosted server's key) and a lower-case token as the URL's only user were kept, in a stdio
 * server's `args`, a remote server's `url` and a recorded `PIP_INDEX_URL` or `UV_INDEX_URL`, and so
 * in the reading `push` sends. A reason quoting one kept it too.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withoutSecrets } from "../src/audit";
import type { ConfiguredServer } from "../src/config/types";
import { lockTransport } from "../src/lock/build";
import { launchOf } from "../src/lock/launch";

/*
 * Token-shaped values are built at run time and never written whole: a literal one in this
 * repository is what GitHub's push protection refused once.
 */
const joined = (...parts: string[]) => parts.join("");
const MIXED_16 = joined("Ab3d", "Ef6h", "Ij9k", "Lm2n");
const MIXED_20 = joined("Zq8x", "T3vN", "w7Kd", "2Lp9", "Rf4H");
const LOWER_21 = joined("t0k3n", "abcdefghij", "klmnop");
const INDEX = `https://dl.cloudsmith.io/${MIXED_16}/acme/internal/python/simple/`;
const SOURCE = { client: "claude-code" as const, file: ".mcp.json" };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function stdio(env: Record<string, string>): ConfiguredServer {
  const args = ["--index-url", INDEX, "acme-mcp==1.0.0"];
  return { name: "packages", source: SOURCE, transport: { type: "stdio", command: "uvx", args, env, asWritten: { command: "uvx", args, env } } };
}

function remote(url: string): ConfiguredServer {
  return { name: "hosted", source: SOURCE, transport: { type: "http", url, headers: {}, asWritten: { url } } };
}

describe("a key in an address", () => {
  it("is left out of a stdio server's arguments and a remote server's address in the lock", () => {
    expect(lockTransport(stdio({}))).toMatchObject({ args: ["--index-url", "https://dl.cloudsmith.io/REDACTED/acme/internal/python/simple/", "acme-mcp==1.0.0"] });
    expect(lockTransport(remote(`https://mcp.acme.example/${MIXED_20}/mcp`))).toMatchObject({ url: "https://mcp.acme.example/REDACTED/mcp" });
  });

  it("is left out of the variables the launch record holds, in the path and as the only user", async () => {
    const root = await mkdtemp(join(tmpdir(), "stanchit-url-credentials-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const server = stdio({ PIP_INDEX_URL: `https://${LOWER_21}@pypi.acme.example/simple`, UV_INDEX_URL: INDEX });
    if (server.transport.type !== "stdio") throw new Error("not stdio");
    const { launch } = await launchOf(server.transport, root, undefined);
    expect(launch.env).toEqual({ PIP_INDEX_URL: "https://REDACTED@pypi.acme.example/simple", UV_INDEX_URL: "https://dl.cloudsmith.io/REDACTED/acme/internal/python/simple/" });
    expect(JSON.stringify(launch)).not.toMatch(new RegExp(`${MIXED_16}|${LOWER_21}`));
  });

  // GOPROXY lists its proxies with `,` and `|`; read as one URL, every one after the first kept its password.
  it("is left out of every address in a variable that lists several", async () => {
    const root = await mkdtemp(join(tmpdir(), "stanchit-url-credentials-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const server = stdio({ GOPROXY: `https://proxy.golang.org,https://ci:${MIXED_16}@goproxy.acme.example/|direct` });
    if (server.transport.type !== "stdio") throw new Error("not stdio");
    const { launch } = await launchOf(server.transport, root, undefined);
    expect(launch.env).toEqual({ GOPROXY: "https://proxy.golang.org,https://ci:REDACTED@goproxy.acme.example/|direct" });
  });

  it("is left out of a failure reason that quotes it", () => {
    const quoted = (secret: string) => `Cannot POST /${secret}/mcp: invalid credentials`;
    expect(withoutSecrets(quoted(MIXED_20), remote(`https://mcp.acme.example/${MIXED_20}/mcp`))).toBe("Cannot POST /[redacted]/mcp: invalid credentials");
    expect(withoutSecrets(`fetching ${INDEX} failed`, stdio({}))).not.toContain(MIXED_16);
    // A value the launch record holds, which a launcher prints when the index refuses it.
    expect(withoutSecrets(`403 from https://dl.cloudsmith.io/${MIXED_20}/acme/`, { ...stdio({ UV_INDEX_URL: `https://dl.cloudsmith.io/${MIXED_20}/acme/` }) })).not.toContain(MIXED_20);
  });
});
