/**
 * The two places the BOM reads a lock's strings into another format's: integrity into CycloneDX
 * hashes, and provenance into package URLs. Each has to be exact or absent; a hash or a purl
 * written wrong is a finding somebody else's scanner reports against nothing.
 */
import { describe, expect, it } from "vitest";
import { hashesOf, npmGroupAndName, purlOf } from "../src/bom/cyclonedx";

describe("hashesOf", () => {
  it("reads npm's SRI integrity as hex", () => {
    expect(hashesOf(`sha512-${Buffer.alloc(64, 255).toString("base64")}`)).toEqual([{ alg: "SHA-512", content: "ff".repeat(64) }]);
  });

  it("reads every hash an SRI list gives, once each", () => {
    const sha256 = Buffer.alloc(32, 1).toString("base64");
    const sha1 = Buffer.alloc(20, 2).toString("base64");
    expect(hashesOf(`sha256-${sha256} sha1-${sha1} sha256-${sha256}`)).toEqual([
      { alg: "SHA-256", content: "01".repeat(32) },
      { alg: "SHA-1", content: "02".repeat(20) },
    ]);
  });

  it("reads sha256:<hex>, npm's sha1:<hex> fallback, and bare hex", () => {
    expect(hashesOf(`sha256:${"AB".repeat(32)}`)).toEqual([{ alg: "SHA-256", content: "ab".repeat(32) }]);
    expect(hashesOf(`sha1:${"c".repeat(40)}`)).toEqual([{ alg: "SHA-1", content: "c".repeat(40) }]);
    expect(hashesOf("d".repeat(64))).toEqual([{ alg: "SHA-256", content: "d".repeat(64) }]);
  });

  it("leaves out what does not decode to its algorithm's length", () => {
    expect(hashesOf(`sha512-${Buffer.alloc(32, 1).toString("base64")}`)).toEqual([]);
    expect(hashesOf(`sha256:${"a".repeat(63)}`)).toEqual([]);
    expect(hashesOf("md5-abc")).toEqual([]);
    expect(hashesOf(undefined)).toEqual([]);
  });
});

describe("npmGroupAndName", () => {
  it("puts an npm scope in the group and leaves the bare name", () => {
    expect(npmGroupAndName("@modelcontextprotocol/server-memory")).toEqual({ group: "@modelcontextprotocol", name: "server-memory" });
  });

  it("leaves a name whole when it has no scope, or a scope with nothing after it", () => {
    expect(npmGroupAndName("left-pad")).toEqual({ name: "left-pad" });
    expect(npmGroupAndName("@acme")).toEqual({ name: "@acme" });
    expect(npmGroupAndName("@acme/")).toEqual({ name: "@acme/" });
    expect(npmGroupAndName("@/server")).toEqual({ name: "@/server" });
  });
});

describe("purlOf", () => {
  it("writes npm packages, scoped or not, with the scope's @ encoded", () => {
    expect(purlOf({ ecosystem: "npm", name: "left-pad", version: "1.3.0" })).toBe("pkg:npm/left-pad@1.3.0");
    expect(purlOf({ ecosystem: "npm", name: "@acme/server", version: "2.0.0+build.1" })).toBe("pkg:npm/%40acme/server@2.0.0%2Bbuild.1");
  });

  it("writes nothing for a package it cannot name exactly", () => {
    expect(purlOf({ ecosystem: "npm", name: "left-pad" })).toBeUndefined();
    expect(purlOf({ ecosystem: "npm", name: "@acme", version: "1.0.0" })).toBeUndefined();
    expect(purlOf({ ecosystem: "oci", name: "ghcr.io/acme/server", requested: "latest" })).toBeUndefined();
    expect(purlOf({ ecosystem: "file", name: "server.js", integrity: `sha256:${"a".repeat(64)}` })).toBeUndefined();
  });

  it("writes PyPI names as the purl spec asks: lower case, _ as -", () => {
    expect(purlOf({ ecosystem: "pypi", name: "MCP_Server_Fetch", version: "2.0.1" })).toBe("pkg:pypi/mcp-server-fetch@2.0.1");
  });

  it("writes an image by digest, keeping a registry's port and dropping the tag", () => {
    const digest = `sha256:${"e".repeat(64)}`;
    expect(purlOf({ ecosystem: "oci", name: "localhost:5000/team/Image:1.0", integrity: digest })).toBe(
      `pkg:oci/image@sha256%3A${"e".repeat(64)}?repository_url=localhost%3A5000/team/Image`,
    );
    expect(purlOf({ ecosystem: "oci", name: "mcp/github", integrity: digest })).toBe(`pkg:oci/github@sha256%3A${"e".repeat(64)}?repository_url=mcp/github`);
    expect(purlOf({ ecosystem: "oci", name: `ghcr.io/acme/server@${digest}`, integrity: digest })).toBe(
      `pkg:oci/server@sha256%3A${"e".repeat(64)}?repository_url=ghcr.io/acme/server`,
    );
  });

  it("reads an image name a pull request wrote in linear time", () => {
    // Shaped to make `/@.*$/` backtrack: every `@` starts a match that fails at the newline.
    const start = performance.now();
    purlOf({ ecosystem: "oci", name: `${"@".repeat(100_000)}\n`, integrity: `sha256:${"e".repeat(64)}` });
    purlOf({ ecosystem: "oci", name: `a${":".repeat(100_000)}\n`, integrity: `sha256:${"e".repeat(64)}` });
    expect(performance.now() - start).toBeLessThan(500);
  });
});
