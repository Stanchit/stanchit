/**
 * A git source's host as git, curl and ssh read it, not only as `new URL` reads it.
 *
 * `new URL` is the WHATWG parser: it reads a backslash in an `http:` URL as a slash, and does no IPv4
 * parsing for `ssh:`, which is not a scheme it knows. curl and ssh read the same text another way,
 * so a host the check passed was not always the host git connected to. A listener on 127.0.0.1
 * stands in for what such a URL reaches; nothing here leaves the machine.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capturePlugins } from "../src/plugins/capture";
import { inetAton } from "../src/plugins/git-url";
import { Fetches, fetchSource, gitRemote, type Marketplace } from "../src/plugins/resolve";
import { repository, settings } from "./plugin-fixtures";

const REFUSED = /loopback, link-local or metadata|could read differently/;

describe("a git URL's host, read as git, curl and ssh read it", () => {
  it("refuses a backslash, a percent sign in the host or a second @ before the path", () => {
    for (const url of [
      // WHATWG reads the backslash as a slash and the host as 192.0.2.1; curl connects to 127.0.0.1.
      "http://192.0.2.1\\@127.0.0.1:45691/admin/repo.git",
      "https://example.com\\@169.254.169.254/acme/tools.git",
      // git decodes an ssh URL before it splits it, so %2F ends the host early.
      "ssh://127.0.0.1%2F@example.com/acme/tools.git",
      "ssh://%31%32%37.0.0.1/acme/tools.git",
      "https://%31%32%37.0.0.1/acme/tools.git",
      // curl takes the first @, WHATWG the last.
      "http://a@127.0.0.1@example.com/acme/tools.git",
    ]) {
      expect(gitRemote(url, false), url).toMatchObject({ ok: false, reason: expect.stringMatching(REFUSED) });
    }
  });

  it("reads an ssh or scp-style host as inet_aton does: short, decimal, octal and hex", () => {
    for (const url of [
      "ssh://git@127.1:2222/acme/tools.git",
      "ssh://2130706433/acme/tools.git",
      "ssh://git@0x7f000001/acme/tools.git",
      "ssh://169.254.43518/latest/x.git",
      "ssh://git@0177.0.0.1/acme/tools.git",
      "git@0:acme/tools.git",
      "git@127.1:acme/tools.git",
      "git@0xa9.0xfe.0xa9.0xfe:acme/tools.git",
      "git@2852039166:acme/tools.git",
      // A number that is no address by inet_aton's rules is no host name either.
      "ssh://git@127.0.0.256/acme/tools.git",
      "git@08.1:acme/tools.git",
    ]) {
      expect(gitRemote(url, false), url).toMatchObject({ ok: false, reason: expect.stringMatching(REFUSED) });
    }
  });

  it("reads a bracketed IPv6 host for ssh, and refuses brackets around anything else", () => {
    for (const url of ["ssh://git@[::1]/acme/tools.git", "ssh://git@[::ffff:127.0.0.1]:22/acme/tools.git", "git@[fe80::1]:acme/tools.git", "ssh://git@[fd00:ec2::254]/x.git"]) {
      expect(gitRemote(url, false), url).toMatchObject({ ok: false, reason: expect.stringMatching(REFUSED) });
    }
    for (const url of ["ssh://git@[127.0.0.1]/acme/tools.git", "[git@127.0.0.1]:acme/tools.git", "ssh://[git@127.0.0.1]/acme/tools.git"]) {
      expect(gitRemote(url, false).ok, url).toBe(false);
    }
  });

  it("refuses what git would not read as the URL it looks like", () => {
    // No `//`: git reads it as user@host:path with the host `https`, WHATWG as https://example.com.
    expect(gitRemote("https:example.com/acme/tools.git", false).ok).toBe(false);
    expect(gitRemote("http://exa mple.com/acme/tools.git", false).ok).toBe(false);
    expect(gitRemote("ssh://git@-oProxyCommand=x/acme/tools.git", false).ok).toBe(false);
  });

  it("passes the remotes people write", () => {
    for (const url of [
      "https://github.com/acme/tools.git",
      "git@github.com:acme/tools.git",
      "ssh://git@gitlab.com:2222/group/sub/project.git",
      "ssh://git@[2001:db8::1]/acme/tools.git",
      "https://user:p%40ss@git.example.com/acme/tools.git",
      "http://10.0.0.5/acme/tools.git",
      "git@10.0.0.5:acme/tools.git",
      "ssh://git@1.2.3.4/acme/tools.git",
      "https://git.example.com:8443/acme/tools.git?x=1#y",
    ]) {
      expect(gitRemote(url, false), url).toEqual({ ok: true });
    }
  });

  it("reads numbers as inet_aton reads them", () => {
    expect(inetAton("127.1")).toBe("127.0.0.1");
    expect(inetAton("2130706433")).toBe("127.0.0.1");
    expect(inetAton("0x7f.1")).toBe("127.0.0.1");
    expect(inetAton("0177.0.0.01")).toBe("127.0.0.1");
    expect(inetAton("169.254.43518")).toBe("169.254.169.254");
    expect(inetAton("0")).toBe("0.0.0.0");
    expect(inetAton("1.2.3.4")).toBe("1.2.3.4");
    expect(inetAton("256.1")).toBeUndefined();
    expect(inetAton("1.2.3.4.5")).toBeUndefined();
    expect(inetAton("08")).toBeUndefined();
    expect(inetAton("github.com")).toBeUndefined();
    expect(inetAton("1.2.3.")).toBeUndefined();
  });
});

describe("a refused git URL is never fetched", () => {
  let server: Server;
  let port: number;
  let connections: number;
  beforeEach(async () => {
    connections = 0;
    server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const none: Marketplace = { recorded: { source: "settings" }, catalogue: { plugins: [] }, files: { kind: "none", why: "no marketplace" } };

  it("by a plugin source, whatever form reaches loopback", async () => {
    const fetches = new Fetches({ projectRoot: process.cwd(), timeoutMs: 15_000, localSources: false, env: {} });
    try {
      for (const url of [`http://192.0.2.1\\@127.0.0.1:${port}/admin/repo.git`, `ssh://git@127.1:${port}/acme/tools.git`]) {
        await expect(fetchSource({ source: "url", url }, none, fetches, { timeoutMs: 15_000, localSources: false }), url).rejects.toThrow(REFUSED);
      }
    } finally {
      await fetches.dispose();
    }
    expect(connections).toBe(0);
  }, 40_000);

  it("by a git marketplace, as the settings declare it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "stanchit-git-hosts-")));
    try {
      await repository(root, { "README.md": "x\n" });
      await settings(root, {
        extraKnownMarketplaces: { "acme-tools": { source: { source: "git", url: `ssh://git@0x7f000001:${port}/acme/tools.git` } } },
        enabledPlugins: { "formatter@acme-tools": true },
      });
      const { failures } = await capturePlugins({ projectRoot: root, localSources: false, timeoutMs: 15_000, env: {} });
      expect(failures.map((failure) => failure.reason)).toEqual([expect.stringMatching(REFUSED)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    expect(connections).toBe(0);
  }, 40_000);
});
