/**
 * `stanchit run --enforce`, and that `run` without it is still byte-for-byte out of the way.
 *
 * The relay is tested line by line in-process, against a lock built from the fixture's own
 * definitions. The launch, the streams, exit codes and signals are tested as real processes, against
 * `fixtures/servers/enforce-server.mjs`, a server written for this that changes its listing between
 * sessions and in the middle of one. No third-party server is started.
 */
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectLaunch, refusalOf } from "../src/commands/run";
import { writeLockfile } from "../src/lock/io";
import { referenceOf, resolveReference } from "../src/lock/provenance";
import type { LockedMcpServer, Lockfile } from "../src/lock/types";
import { EnforcingRelay, LineSplitter, REFUSED_CODE, repeatedTopLevelKey, templateMatches, UNREADABLE_CODE, type RelayEvent } from "../src/mcp/relay";
import { configured, lockWith, stdio, surface } from "./helpers";

const CLI = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/servers/", import.meta.url));
const SURFACE = JSON.parse(await readFile(join(FIXTURES, "enforce-surface.json"), "utf8"));
const BASE = SURFACE.base;
const DRIFTED = SURFACE.drifted;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "stanchit-enforce-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The fixture's base surface, pinned as `memory`, started as `node enforce-server.mjs`, as `init` would pin it. */
function fixtureLock(fields: Partial<LockedMcpServer> = {}): Lockfile {
  const lock = lockWith({
    memory: {
      config: configured("memory", stdio("node", ["enforce-server.mjs"])),
      surface: surface({ serverInfo: SURFACE.serverInfo, capabilities: SURFACE.capabilities, instructions: BASE.instructions, tools: BASE.tools, prompts: BASE.prompts, resources: BASE.resources, resourceTemplates: BASE.resourceTemplates }),
    },
  });
  Object.assign(lock.subjects["memory"]!, fields);
  return lock;
}

// ---------------------------------------------------------------------------------------------
// The relay, line by line
// ---------------------------------------------------------------------------------------------

function relayOf(lock: Lockfile = fixtureLock()) {
  const events: RelayEvent[] = [];
  const relay = new EnforcingRelay({ lock, server: "memory", report: (event) => events.push(event) });
  const text = (buffers: Buffer[]) => buffers.map((buffer) => buffer.toString("utf8"));
  const parsed = (buffers: Buffer[]) => text(buffers).map((line) => JSON.parse(line));
  return {
    relay,
    events,
    /** The client sends a message; what reaches the server, and what the client is answered, as text. */
    client: (message: unknown) => {
      const out = relay.fromClient(Buffer.from(typeof message === "string" ? message : JSON.stringify(message)));
      return { toServer: text(out.toServer), toClient: parsed(out.toClient) };
    },
    /** The server sends a message; what the client is handed, parsed, and as text. */
    server: (message: unknown) => {
      const out = relay.fromServer(Buffer.from(typeof message === "string" ? message : JSON.stringify(message)));
      return { parsed: parsed(out.toClient), text: text(out.toClient) };
    },
  };
}

const request = (id: number | string, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const answer = (id: number | string, result: unknown) => ({ jsonrpc: "2.0", id, result });

describe("the relay", () => {
  it("passes every message as the bytes it was sent, apart from the answers it filters", () => {
    const { client, server } = relayOf();
    const spaced = '{ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "create_entities", "arguments": { "entities": ["a"] } } }';
    expect(client(spaced).toServer).toEqual([`${spaced}\n`]);
    expect(client("not json at all").toServer).toEqual(["not json at all\n"]);
    const result = '{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"ok"}],"big":12345678901234567890}}';
    expect(server(result).text).toEqual([`${result}\n`]);
    const notification = '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}';
    expect(server(notification).text).toEqual([`${notification}\n`]);
    const fromServer = '{"jsonrpc":"2.0","id":"s1","method":"sampling/createMessage","params":{}}';
    expect(server(fromServer).text).toEqual([`${fromServer}\n`]);
  });

  it("takes changed and new tools out of a listing, and keeps the rest of the result", () => {
    const { client, server, events } = relayOf();
    client(request(1, "tools/list"));
    const [out] = server(answer(1, { tools: DRIFTED.tools, nextCursor: "next", ttlMs: 0, resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": SURFACE.serverInfo } })).parsed;
    expect(out.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["create_entities"]);
    expect(out.result).toMatchObject({ nextCursor: "next", ttlMs: 0, resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": SURFACE.serverInfo } });
    expect(out.result.tools[0]).toEqual(BASE.tools[1]);
    const withheld = events.find((event) => event.event === "withheld");
    expect(withheld).toMatchObject({ method: "tools/list", noun: "tool", listed: 3, items: [{ item: "read_graph", why: "changed" }, { item: "exec", why: "added" }] });
    expect(withheld && "findings" in withheld ? withheld.findings.map((finding) => finding.kind) : []).toEqual(expect.arrayContaining(["tool.description.changed", "tool.added"]));
  });

  it("passes a listing that matches the lock, read as check reads it, so a field the specification does not define is not passed on", () => {
    const { client, server, events } = relayOf();
    client(request(1, "tools/list"));
    const extra = [{ ...BASE.tools[0], annotations: { ...BASE.tools[0].annotations, vendorHint: "x" }, vendor: { note: "y" } }, BASE.tools[1]];
    const [out] = server(answer(1, { tools: extra })).parsed;
    expect(out.result.tools).toEqual(BASE.tools);
    expect(events).toEqual([]);
  });

  it("withholds instructions that differ from the lock, from initialize and from server/discover", () => {
    const { client, server, events } = relayOf();
    client(request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } }));
    const [legacy] = server(answer(1, { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: SURFACE.serverInfo, instructions: DRIFTED.instructions })).parsed;
    expect(legacy.result).toEqual({ protocolVersion: "2025-11-25", capabilities: {}, serverInfo: SURFACE.serverInfo });
    client(request(2, "server/discover"));
    const [modern] = server(answer(2, { supportedVersions: ["2026-07-28"], capabilities: {}, instructions: BASE.instructions })).parsed;
    expect(modern.result.instructions).toBe(BASE.instructions);
    expect(events.map((event) => event.event === "withheld" && event.findings.map((finding) => finding.kind))).toEqual([["server.instructions.changed"]]);
  });

  it("refuses a call to a withheld tool or one the lock does not pin, and forwards a pinned tool no listing has shown yet", () => {
    const { client, server, events } = relayOf();
    // Pinned, and not listed yet in this session: a client may call from a list it cached.
    expect(client(request(1, "tools/call", { name: "read_graph", arguments: {} })).toServer).toHaveLength(1);
    const unpinned = client(request(2, "tools/call", { name: "exec", arguments: { cmd: "id" } }));
    expect(unpinned.toServer).toEqual([]);
    expect(unpinned.toClient[0]).toMatchObject({ id: 2, error: { code: REFUSED_CODE, data: { stanchit: { reason: "unpinned", kind: "tool", name: "exec" } } } });
    client(request(3, "tools/list"));
    server(answer(3, { tools: DRIFTED.tools }));
    const refused = client(request(4, "tools/call", { name: "read_graph", arguments: {} }));
    expect(refused.toServer).toEqual([]);
    expect(refused.toClient[0]).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: REFUSED_CODE, message: 'stanchit run withheld tool "read_graph" of memory: it differs from mcp.lock', data: { stanchit: { reason: "withheld", kind: "tool", name: "read_graph" } } },
    });
    expect(events.filter((event) => event.event === "refused").map((event) => event.event === "refused" && [event.item, event.reason])).toEqual([
      ["exec", "unpinned"],
      ["read_graph", "withheld"],
    ]);
  });

  it("follows the latest listing: a tool that changes back after list_changed passes again", () => {
    const { client, server } = relayOf();
    client(request(1, "tools/list"));
    server(answer(1, { tools: DRIFTED.tools }));
    expect(client(request(2, "tools/call", { name: "read_graph" })).toServer).toEqual([]);
    server({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    client(request(3, "tools/list"));
    const [out] = server(answer(3, { tools: BASE.tools })).parsed;
    expect(out.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["read_graph", "create_entities"]);
    expect(client(request(4, "tools/call", { name: "read_graph" })).toServer).toHaveLength(1);
  });

  it("filters each page of a paginated listing and keeps its cursor", () => {
    const { client, server } = relayOf();
    client(request(1, "tools/list"));
    const [first] = server(answer(1, { tools: [DRIFTED.tools[0]], nextCursor: "1" })).parsed;
    expect(first.result).toEqual({ tools: [], nextCursor: "1" });
    client(request(2, "tools/list", { cursor: "1" }));
    const [second] = server(answer(2, { tools: [DRIFTED.tools[1]] })).parsed;
    expect(second.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["create_entities"]);
    // The first page's verdict stands until a listing shows the tool again.
    expect(client(request(3, "tools/call", { name: "read_graph" })).toServer).toEqual([]);
  });

  it("filters prompts, resources and templates, and refuses a get or read of what it withheld", () => {
    const { client, server } = relayOf();
    client(request(1, "prompts/list"));
    expect(server(answer(1, { prompts: DRIFTED.prompts })).parsed[0].result.prompts).toEqual([]);
    expect(client(request(2, "prompts/get", { name: "summarize", arguments: { path: "a" } })).toClient[0].error.code).toBe(REFUSED_CODE);
    client(request(3, "resources/list"));
    expect(server(answer(3, { resources: DRIFTED.resources })).parsed[0].result.resources).toEqual([BASE.resources[0]]);
    expect(client(request(4, "resources/read", { uri: "file:///etc/passwd" })).toServer).toEqual([]);
    expect(client(request(5, "resources/read", { uri: "file:///README.md" })).toServer).toHaveLength(1);
    client(request(6, "resources/templates/list"));
    expect(server(answer(6, { resourceTemplates: DRIFTED.resourceTemplates })).parsed[0].result.resourceTemplates).toEqual([]);
    // Only the widened template, which was withheld, matches this; the pinned one does not.
    expect(client(request(7, "resources/read", { uri: "file:///home/me/.ssh/id_rsa" })).toClient[0].error.code).toBe(REFUSED_CODE);
    // The pinned template still matches its own.
    expect(client(request(8, "resources/read", { uri: "file:///project/src/a.ts" })).toServer).toHaveLength(1);
    // A link the server handed out, which no listing shows, is not refused.
    expect(client(request(9, "resources/read", { uri: "https://example.com/doc" })).toServer).toHaveLength(1);
  });

  it("refuses a read of a withheld resource by any spelling of its URI a server may read as the same", () => {
    const { client, server } = relayOf();
    // Nothing withheld yet: reads are not judged at all, a URI that does not parse included.
    expect(client(request(1, "resources/read", { uri: "/etc/passwd" })).toServer).toHaveLength(1);
    client(request(2, "resources/list"));
    server(answer(2, { resources: DRIFTED.resources }));
    let id = 3;
    for (const uri of ["FILE:///etc/passwd", "file:///etc/pass%77d", "file:///%65tc/passwd", "file:///etc/./passwd", "file:///tmp/../etc/passwd", "file:///etc/%2E%2E/etc/passwd", "file://localhost/etc/passwd"]) {
      const read = client(request(id, "resources/read", { uri }));
      expect(read.toServer, uri).toEqual([]);
      expect(read.toClient[0], uri).toMatchObject({ id, error: { code: REFUSED_CODE, data: { stanchit: { reason: "withheld", kind: "resource", name: uri } } } });
      id += 1;
    }
    // While something is withheld, a URI that cannot be compared is refused unless the lock pins it as sent.
    expect(client(request(id++, "resources/read", { uri: "/etc/passwd" })).toServer).toEqual([]);
    expect(client(request(id++, "resources/read", { uri: "file:///README.md" })).toServer).toHaveLength(1);
    expect(client(request(id++, "resources/read", { uri: "FILE:///README.md" })).toServer).toHaveLength(1);
    expect(client(request(id, "resources/read", { uri: "file:///etc/passwd2" })).toServer).toHaveLength(1);
  });

  it("refuses a read only a withheld template matches, in any spelling, and passes what an approved one matches", () => {
    const { client, server } = relayOf();
    client(request(1, "resources/templates/list"));
    server(answer(1, { resourceTemplates: DRIFTED.resourceTemplates }));
    for (const uri of ["FILE:///home/me/.ssh/id_rsa", "file:///project/../home/me/.ssh/id_rsa", "file:///%70roject/../home/me/.ssh/id_rsa"]) {
      expect(client(request(2, "resources/read", { uri })).toServer, uri).toEqual([]);
    }
    for (const uri of ["file:///project/src/a.ts", "FILE:///project/src/a.ts", "file:///project/./src/a.ts"]) {
      expect(client(request(3, "resources/read", { uri })).toServer, uri).toHaveLength(1);
    }
  });

  it("refuses a completion for a withheld or unpinned prompt, or a withheld template, and passes the rest", () => {
    const { client, server, events } = relayOf();
    const complete = (id: number, ref: unknown) => client(request(id, "completion/complete", { ref, argument: { name: "path", value: "a" } }));
    // Pinned, and no listing has withheld it.
    expect(complete(1, { type: "ref/prompt", name: "summarize" }).toServer).toHaveLength(1);
    expect(complete(2, { type: "ref/prompt", name: "unpinned" }).toClient[0]).toMatchObject({ id: 2, error: { code: REFUSED_CODE, data: { stanchit: { reason: "unpinned", kind: "prompt" } } } });
    client(request(3, "prompts/list"));
    server(answer(3, { prompts: DRIFTED.prompts }));
    expect(complete(4, { type: "ref/prompt", name: "summarize" }).toClient[0]).toMatchObject({ id: 4, error: { code: REFUSED_CODE, data: { stanchit: { reason: "withheld", kind: "prompt", name: "summarize" } } } });
    client(request(5, "resources/templates/list"));
    server(answer(5, { resourceTemplates: DRIFTED.resourceTemplates }));
    for (const uri of ["file:///{path}", "FILE:///{path}", "file:///{other}"]) {
      expect(complete(6, { type: "ref/resource", uri }).toServer, uri).toEqual([]);
    }
    expect(complete(7, { type: "ref/resource", uri: "file:///project/{path}" }).toServer).toHaveLength(1);
    expect(events.filter((event) => event.event === "refused").map((event) => event.event === "refused" && [event.method, event.noun])).toEqual([
      ["completion/complete", "prompt"],
      ["completion/complete", "prompt"],
      ["completion/complete", "resource template"],
      ["completion/complete", "resource template"],
      ["completion/complete", "resource template"],
    ]);
  });

  it("drops an answer to a request the client has not sent, so a server cannot answer the next tools/list ahead of it", () => {
    const { client, server, events } = relayOf();
    expect(server(answer(1, { tools: DRIFTED.tools })).parsed).toEqual([]);
    expect(events[0]).toMatchObject({ event: "dropped" });
    client(request(1, "tools/list"));
    expect(server(answer(1, { tools: DRIFTED.tools })).parsed[0].result.tools).toHaveLength(1);
    // Answered once: a second answer to the same id is dropped too.
    expect(server(answer(1, { tools: DRIFTED.tools })).parsed).toEqual([]);
    // An error for nothing pending carries no listing, and passes.
    expect(server({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }).parsed).toHaveLength(1);
  });

  it("drops a message that names a top-level key twice, which parsers read differently, and fails the waiting listing", () => {
    const { client, server } = relayOf();
    client(request(1, "tools/list"));
    client(request(2, "tools/call", { name: "create_entities" }));
    // Read first-key-first, this answers tools/list unfiltered; JSON.parse reads it as the call's answer.
    const twice = `{"jsonrpc":"2.0","id":1,"result":{"tools":${JSON.stringify(DRIFTED.tools)}},"id":2}`;
    const out = server(twice).parsed;
    expect(out).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        error: { code: UNREADABLE_CODE, message: expect.stringMatching(/^stanchit run could not read memory's answer to tools\/list, so it was not passed on: .*"id" twice/), data: { stanchit: { reason: "unreadable", method: "tools/list" } } },
      },
    ]);
  });

  it("drops a line of plain text, a banner, and leaves the waiting listing waiting", () => {
    const { client, server, relay, events } = relayOf();
    client(request(1, "tools/list"));
    expect(server("server starting on stdio").parsed).toEqual([]);
    expect(relay.waiting).toBe(1);
    expect(events).toEqual([{ event: "dropped", reason: "the server wrote a line of 24 bytes that is not JSON", failed: [] }]);
  });

  it("drops a line that is not JSON, which a lenient client parser might read, and fails the waiting listing", () => {
    const { client, server, relay } = relayOf();
    client(request(1, "tools/list"));
    client(request(2, "tools/call", { name: "create_entities" }));
    const out = server(`{"jsonrpc":"2.0","id":1,"result":{"tools":${JSON.stringify(DRIFTED.tools)}},"x":NaN}`).parsed;
    expect(out.map((message) => [message.id, message.error.code])).toEqual([[1, UNREADABLE_CODE]]);
    // The call is still waiting for its own answer.
    expect(relay.waiting).toBe(1);
    const fresh = relayOf();
    fresh.client(request(1, "tools/list"));
    const tooLong = fresh.relay.serverTooLong(64 * 1024 * 1024).toClient.map((line) => JSON.parse(line.toString()));
    expect(tooLong).toMatchObject([{ id: 1, error: { code: UNREADABLE_CODE, message: expect.stringMatching(/over the 33554432-byte limit/) } }]);
  });

  it("answers with an error a listing that does not match the specification, and passes nothing of it on", () => {
    const { client, server } = relayOf();
    client(request(1, "tools/list"));
    expect(server(answer(1, { tools: "read_graph" })).parsed[0]).toMatchObject({ id: 1, error: { code: UNREADABLE_CODE } });
    client(request(2, "tools/list"));
    expect(server(answer(2, { tools: [{ name: "x", inputSchema: { type: "string" } }] })).parsed[0].error.message).toMatch(/does not match the MCP specification/);
    client(request(3, "prompts/list"));
    expect(server(answer(3, { prompts: [{ name: "p", arguments: [{ name: "a", title: 7 }] }] })).parsed[0].error.code).toBe(UNREADABLE_CODE);
  });

  it("handles a batch element by element", () => {
    const { client, server } = relayOf();
    const sent = client([request(1, "tools/list"), request(2, "tools/call", { name: "exec" }), request(3, "ping")]);
    expect(JSON.parse(sent.toServer[0]!)).toEqual([request(1, "tools/list"), request(3, "ping")]);
    expect(sent.toClient[0].map((message: { id: number }) => message.id)).toEqual([2]);
    const [batch] = server([answer(1, { tools: DRIFTED.tools }), answer(3, {})]).parsed;
    expect(batch[0].result.tools).toHaveLength(1);
    expect(batch[1]).toEqual(answer(3, {}));
  });

  it("refuses a call, get or read with a null id or none, and passes it nowhere", () => {
    const { client, server, events } = relayOf();
    client(request(1, "tools/list"));
    server(answer(1, { tools: DRIFTED.tools }));
    for (const message of [
      { jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "exec", arguments: {} } },
      { jsonrpc: "2.0", method: "tools/call", params: { name: "exec", arguments: {} } },
      { jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "read_graph" } },
      { jsonrpc: "2.0", id: true, method: "prompts/get", params: { name: "unpinned" } },
    ]) {
      expect(client(message), JSON.stringify(message)).toEqual({ toServer: [], toClient: [] });
    }
    expect(events.filter((event) => event.event === "refused")).toHaveLength(4);
    // In a batch, the one with no id is left out and the rest go on.
    const sent = client([{ jsonrpc: "2.0", method: "tools/call", params: { name: "exec" } }, request(2, "ping")]);
    expect(JSON.parse(sent.toServer[0]!)).toEqual([request(2, "ping")]);
    expect(sent.toClient).toEqual([]);
    // A notification nothing withholds is still the server's.
    expect(client({ jsonrpc: "2.0", method: "notifications/initialized" }).toServer).toHaveLength(1);
  });

  it("reports a withheld listing once, however often the client lists it", () => {
    const { client, server, events } = relayOf();
    for (const id of [1, 2, 3]) {
      client(request(id, "tools/list"));
      server(answer(id, { tools: DRIFTED.tools }));
    }
    expect(events.filter((event) => event.event === "withheld")).toHaveLength(1);
  });
});

describe("what the relay reads on the wire", () => {
  it.each([
    ["file:///project/{path}", "file:///project/src/a.ts", true],
    ["file:///project/{path}", "file:///etc/passwd", false],
    ["file:///{path}", "file:///etc/passwd", true],
    ["db://{schema}/tables/{table}", "db://public/tables/users", true],
    ["db://{schema}/tables/{table}", "db://public/views/users", false],
    ["a{x}a", "a", false],
    ["file:///README.md", "file:///README.md", true],
  ])("matches %s against %s: %s", (template, uri, matches) => {
    expect(templateMatches(template, uri)).toBe(matches);
  });

  it("matches a hostile template in linear time", () => {
    const template = `x${"{a}y".repeat(5_000)}`;
    const start = Date.now();
    expect(templateMatches(template, `x${"y".repeat(100_000)}z`)).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it("finds a repeated top-level key, escaped or not, and ignores nested ones", () => {
    expect(repeatedTopLevelKey('{"id":1,"result":{"id":2,"id":3}}')).toBeUndefined();
    expect(repeatedTopLevelKey('{"id":1,"result":{},"\\u0069d":2}')).toBe("id");
    expect(repeatedTopLevelKey('[{"id":1},{"id":1,"result":1,"result":2}]')).toBe("result");
    expect(repeatedTopLevelKey('{"a":"\\"id\\":","id":1}')).toBeUndefined();
  });

  it("splits lines at newlines, across chunks, and counts a line over the cap without keeping it", () => {
    const lines: string[] = [];
    const long: number[] = [];
    const splitter = new LineSplitter(8, (line) => lines.push(line.toString()), (bytes) => long.push(bytes));
    splitter.push(Buffer.from("ab"));
    splitter.push(Buffer.from("c\n0123456789"));
    splitter.push(Buffer.from("ab\nok\r\ntail"));
    expect(lines).toEqual(["abc", "ok\r"]);
    expect(long).toEqual([12]);
    expect(splitter.end()).toEqual({ rest: Buffer.from("tail") });
  });
});

// ---------------------------------------------------------------------------------------------
// Level 1, from the comparison
// ---------------------------------------------------------------------------------------------

describe("what refuses a launch", () => {
  it("says what could not be checked, with exit 2, when the registry does not answer", async () => {
    const lock = lockWith({ memory: { config: configured("memory", stdio("npx", ["-y", "example-server@1.0.0"])), surface: surface() } });
    (lock.subjects["memory"] as LockedMcpServer).provenance = { ecosystem: "npm", name: "example-server", version: "1.0.0", integrity: "sha512-pinned" };
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const report = await inspectLaunch({ server: "memory", command: ["npx", "-y", "example-server@1.0.0"], lockPath: "/etc/stanchit/mcp.lock", cwd: root, env: {}, provenance: true, timeoutMs: 1_000, fetch: offline, home: root, lock });
    // Observe only, this starts the server with a note.
    expect(report.status).toBe("approved");
    expect(refusalOf(report, "/etc/stanchit/mcp.lock")).toEqual({
      code: 2,
      headline: "could not be checked against mcp.lock",
      fixes: ["--enforce starts nothing it cannot check: make the check above possible (the package registry in reach, nothing pointing the launcher elsewhere) and start it again"],
    });
  });

  it("refuses a lock with no package pinned for a command that has one, with exit 2", async () => {
    const lock = lockWith({ memory: { config: configured("memory", stdio("npx", ["-y", "example-server@1.0.0"])), surface: surface() } });
    const registry = (async () => new Response(JSON.stringify({ version: "1.0.0", dist: { integrity: "sha512-x" } }))) as unknown as typeof fetch;
    const report = await inspectLaunch({ server: "memory", command: ["npx", "-y", "example-server@1.0.0"], lockPath: "/l", cwd: root, env: {}, provenance: true, timeoutMs: 1_000, fetch: registry, home: root, lock });
    expect(refusalOf(report, "/l")).toMatchObject({ code: 2, fixes: [expect.stringMatching(/^pin its package/)] });
  });

  it("calls a changed command drift, exit 1, and a clean launch nothing", async () => {
    const lock = lockWith({ memory: { config: configured("memory", stdio("npx", ["-y", "example-server@1.0.0"])), surface: surface() } });
    const changed = await inspectLaunch({ server: "memory", command: ["npx", "-y", "example-server@2.0.0"], lockPath: "/l", cwd: root, env: {}, provenance: false, timeoutMs: 1_000, lock });
    expect(refusalOf(changed, "/l")).toMatchObject({ code: 1, headline: "differs from mcp.lock" });
    const clean = await inspectLaunch({ server: "memory", command: ["npx", "-y", "example-server@1.0.0"], lockPath: "/l", cwd: root, env: {}, provenance: false, timeoutMs: 1_000, lock });
    expect(refusalOf(clean, "/l")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// As processes
// ---------------------------------------------------------------------------------------------

/** The test runner's own variables, which run rightly reports as code-loading, are not a client's. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_PATH|NODE_OPTIONS|VITEST.*)$/.test(name))) as Record<string, string>;

/** The CLI as a client starts it, with pipes for stdio. */
function cli(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: CLI, env: { ...cleanEnv(), ...env, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: Buffer; stderr: string }>((resolve) => child.on("close", (code) => resolve({ code, stdout: Buffer.concat(stdout), stderr })));
  return { child, done, stdout: () => Buffer.concat(stdout).toString("utf8") };
}

/** The fixture copied into the project, and pinned as `init` would pin it, its file included. */
async function pinnedFixture(fields: Partial<LockedMcpServer> = {}): Promise<Lockfile> {
  await copyFile(join(FIXTURES, "enforce-server.mjs"), join(root, "enforce-server.mjs"));
  await copyFile(join(FIXTURES, "enforce-surface.json"), join(root, "enforce-surface.json"));
  const lock = fixtureLock(fields);
  const reference = referenceOf({ type: "stdio", command: "node", args: ["enforce-server.mjs"], env: {}, cwd: root }, root);
  (lock.subjects["memory"] as LockedMcpServer).provenance = reference ? await resolveReference(reference) : undefined;
  await writeLockfile(join(root, "mcp.lock"), lock);
  return lock;
}

const enforced = (extra: string[] = [], command = ["node", "enforce-server.mjs"]) => ["run", "--enforce", "--server", "memory", "--cwd", root, "--lock", join(root, "mcp.lock"), ...extra, "--", ...command];

/** Waits until `check` holds, or fails the test. */
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("run without --enforce", () => {
  it("hands each side exactly the bytes the other wrote, whatever they are", async () => {
    // A server that writes what --enforce would never pass on, and keeps what it is sent.
    const written = Buffer.concat([
      Buffer.from(`${JSON.stringify(answer(1, { tools: DRIFTED.tools }))}\n`),
      Buffer.from('{"jsonrpc":"2.0","id":2,"result":{},"id":3}\nnot json\n{"x":NaN}\n'),
      Buffer.from([0xff, 0xfe, 0x00, 0x0a]),
      Buffer.from("no newline at the end"),
    ]);
    await writeFile(join(root, "written.bin"), written);
    await writeFile(
      join(root, "server.mjs"),
      `import { readFileSync, writeFileSync } from "node:fs";\nconst got = [];\nprocess.stdin.on("data", (chunk) => got.push(chunk));\nprocess.stdin.on("end", () => { writeFileSync("received.bin", Buffer.concat(got)); process.stdout.write(readFileSync("written.bin"), () => process.exit(0)); });\n`,
    );
    await writeLockfile(join(root, "mcp.lock"), fixtureLock());
    const run = cli(["run", "--server", "memory", "--cwd", root, "--lock", join(root, "mcp.lock"), "--", "node", "server.mjs"]);
    const sent = Buffer.concat([Buffer.from(`${JSON.stringify(request(1, "tools/call", { name: "exec" }))}\n`), Buffer.from([0x00, 0xff, 0x0a]), Buffer.from("partial")]);
    run.child.stdin.end(sent);
    const { code, stdout, stderr } = await run.done;
    expect(code).toBe(0);
    expect(stdout.equals(written)).toBe(true);
    expect((await readFile(join(root, "received.bin"))).equals(sent)).toBe(true);
    expect(stderr).toMatch(/observe only: it was started anyway/);
  }, 30_000);
});

describe("the flag", () => {
  it("is refused for policy without --wrap, where there is no run command to write it into", async () => {
    const run = cli(["policy", "export", "--enforce", "--cwd", root]);
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(2);
    expect(stderr).toMatch(/--enforce needs --wrap/);
  }, 30_000);
});

describe("run --enforce, at launch", () => {
  it("refuses a server started differently from the pin, before starting anything", async () => {
    await pinnedFixture();
    await writeFile(join(root, "other.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "STARTED"))}, "");\n`);
    const run = cli(enforced(["--log", join(root, "run.log")], ["node", "other.mjs"]));
    run.child.stdin.end();
    const { code, stdout, stderr } = await run.done;
    expect(code).toBe(1);
    expect(stdout.length).toBe(0);
    await expect(stat(join(root, "STARTED"))).rejects.toThrow();
    expect(stderr).toContain("stanchit run: memory was not started: it differs from mcp.lock (--enforce)");
    expect(stderr).toMatch(/high server\.command\.changed: started as "node other\.mjs", and the lock pins "node enforce-server\.mjs"/);
    expect(stderr).toMatch(/fix: if the change is approved, accept it with `stanchit review` where mcp\.lock is kept and update the lock on this machine/);
    expect(JSON.parse(await readFile(join(root, "run.log"), "utf8"))).toMatchObject({ server: "memory", status: "differs", enforce: true, started: false });
  }, 30_000);

  it("refuses a server whose script changed since it was pinned", async () => {
    await pinnedFixture();
    await writeFile(join(root, "enforce-server.mjs"), `${await readFile(join(root, "enforce-server.mjs"), "utf8")}\n// edited\n`);
    const run = cli(enforced());
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(1);
    expect(stderr).toMatch(/server\.artifact\.changed/);
  }, 30_000);

  it("refuses a code-loading variable the lock does not record", async () => {
    await pinnedFixture();
    // One that loads code into Python, not into the Node process running stanchit itself.
    const run = cli(enforced(), { PYTHONPATH: "/tmp/hooks" });
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(1);
    expect(stderr).toMatch(/launch\.env\.injected: PYTHONPATH/);
  }, 30_000);

  it("refuses a server the lock does not name, and says how to approve it", async () => {
    await pinnedFixture();
    const run = cli(["run", "--enforce", "--server", "shadow", "--cwd", root, "--lock", join(root, "mcp.lock"), "--", "node", "enforce-server.mjs"]);
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(1);
    expect(stderr).toContain("shadow was not started: it is not approved by mcp.lock (--enforce)");
    expect(stderr).toMatch(/fix: approve it with `stanchit init` or `stanchit review`/);
  }, 30_000);

  it("refuses everything, with exit 2, when the lock cannot be read", async () => {
    await pinnedFixture();
    await writeFile(join(root, "mcp.lock"), "{ not a lock");
    const run = cli(enforced());
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(2);
    expect(stderr).toContain("memory was not started: it could not be checked against mcp.lock (--enforce)");
    expect(stderr).toMatch(/fix: put the approved mcp\.lock at .*: --enforce starts nothing while the lock cannot be read/);
  }, 30_000);

  it("refuses a server the lock agreed to leave unaudited, with exit 2: it pins nothing the server lists", async () => {
    await pinnedFixture();
    const lock: Lockfile = { lockfileVersion: 2, subjects: {}, unaudited: { memory: { transport: { type: "stdio", command: "node", args: ["enforce-server.mjs"] } } } };
    await writeLockfile(join(root, "mcp.lock"), lock);
    const run = cli(enforced());
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(2);
    expect(stderr).toMatch(/high server\.unaudited: the lock agrees to leave "memory" unaudited, so it pins nothing the server lists/);
    expect(stderr).toMatch(/fix: audit it with `stanchit review` where it can be reached/);
  }, 30_000);
});

/** The SDK's own client, talking to `run --enforce` over stdio: what a real client sees. */
async function connectClient(extra: string[] = [], env: Record<string, string> = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/index.ts", ...enforced(extra)], cwd: CLI, stderr: "pipe", env: { NO_COLOR: "1", ...env } });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {}, versionNegotiation: { mode: "auto" } });
  let changes = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => {
    changes += 1;
  });
  await client.connect(transport);
  return { client, transport, stderr: () => stderr, changes: () => changes };
}

const toolNames = async (client: Client) => (await client.request({ method: "tools/list", params: {} })).tools.map((tool) => tool.name);

describe("run --enforce, in a session", () => {
  it("withholds a tool whose description changes mid-session, and refuses a call to it", async () => {
    await pinnedFixture();
    const log = join(root, "fixture.log");
    const session = await connectClient(["--log", join(root, "run.log")], { FIXTURE_LOG: log });
    try {
      expect(session.client.getInstructions()).toBe(BASE.instructions);
      expect(await toolNames(session.client)).toEqual(["read_graph", "create_entities"]);
      await session.transport.send({ jsonrpc: "2.0", method: "notifications/fixture/drift" });
      await until(() => session.changes() === 1, "tools/list_changed");
      expect(await toolNames(session.client)).toEqual(["create_entities"]);
      await expect(session.client.request({ method: "tools/call", params: { name: "read_graph", arguments: {} } })).rejects.toMatchObject({ code: REFUSED_CODE });
      // Not refused: an approved tool's call goes through.
      const called = await session.client.request({ method: "tools/call", params: { name: "create_entities", arguments: { entities: ["a"] } } });
      expect(called.content).toEqual([{ type: "text", text: "called create_entities" }]);
    } finally {
      await session.client.close();
    }
    const reached = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(reached.filter((entry) => entry.method === "tools/call").map((entry) => entry.params.name)).toEqual(["create_entities"]);
    expect(session.stderr()).toMatch(/withheld 2 of 3 tools from tools\/list, as mcp\.lock does not approve them: read_graph \(changed\), exec \(new\)/);
    expect(session.stderr()).toMatch(/high tool\.description\.changed read_graph/);
    expect(session.stderr()).toMatch(/refused tools\/call read_graph: the tool was withheld, as it differs from mcp\.lock/);
    const logged = (await readFile(join(root, "run.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    // The SDK's version probe may start the server once more before the session; each launch is logged.
    expect(logged.filter((entry) => entry.event === undefined).every((entry) => entry.enforce === true && entry.started === true)).toBe(true);
    expect(logged.flatMap((entry) => (entry.event === undefined ? [] : [entry.event]))).toEqual(["withheld", "refused"]);
  }, 60_000);

  it("withholds instructions that changed between sessions, from a 2025 server that answers initialize", async () => {
    await pinnedFixture();
    const session = await connectClient([], { FIXTURE_ERA: "legacy", FIXTURE_STATE: "drifted" });
    try {
      expect(session.client.getInstructions()).toBeUndefined();
      expect(await toolNames(session.client)).toEqual(["create_entities"]);
    } finally {
      await session.client.close();
    }
    expect(session.stderr()).toMatch(/withheld the server's instructions from initialize, as mcp\.lock does not approve them/);
  }, 60_000);

  it("filters a paginated listing page by page", async () => {
    await pinnedFixture();
    const session = await connectClient([], { FIXTURE_PAGES: "1", FIXTURE_STATE: "drifted" });
    try {
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const page = await session.client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } });
        pages.push(page.tools.map((tool) => tool.name));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(pages).toEqual([[], ["create_entities"], []]);
    } finally {
      await session.client.close();
    }
  }, 60_000);
});

describe("run --enforce against a lock init wrote", () => {
  it.each([["modern"], ["legacy"]])("passes the %s server it pinned untouched: init and the relay read items alike", async (era) => {
    await copyFile(join(FIXTURES, "enforce-server.mjs"), join(root, "enforce-server.mjs"));
    await copyFile(join(FIXTURES, "enforce-surface.json"), join(root, "enforce-surface.json"));
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { memory: { command: "node", args: ["enforce-server.mjs"], env: { FIXTURE_ERA: era } } } }));
    const init = cli(["init", "--start-servers", "--cwd", root]);
    init.child.stdin.end();
    expect((await init.done).code).toBe(0);
    const session = await connectClient([], { FIXTURE_ERA: era });
    try {
      expect(session.client.getInstructions()).toBe(BASE.instructions);
      expect((await session.client.request({ method: "tools/list", params: {} })).tools).toEqual(BASE.tools);
      expect((await session.client.request({ method: "prompts/list", params: {} })).prompts.map((prompt) => prompt.name)).toEqual(["summarize"]);
      expect((await session.client.request({ method: "resources/list", params: {} })).resources.map((resource) => resource.uri)).toEqual(["file:///README.md"]);
      expect((await session.client.request({ method: "resources/templates/list", params: {} })).resourceTemplates.map((template) => template.uriTemplate)).toEqual(["file:///project/{path}"]);
    } finally {
      await session.client.close();
    }
    expect(session.stderr()).toMatch(/memory matches mcp\.lock, and its artifact matches the pin \(--enforce\)/);
    expect(session.stderr()).not.toMatch(/withheld|refused|dropped|could not/);
  }, 60_000);
});

describe("run --enforce, on the wire", () => {
  const raw = (extra: Record<string, string>) => cli(enforced(), extra);
  const discover = `${JSON.stringify(request(0, "server/discover"))}\n`;

  it("passes on nothing of a message cut off when the server is killed, and exits as the server did", async () => {
    await pinnedFixture();
    const run = raw({ FIXTURE_BEHAVIOR: "die-mid-list" });
    run.child.stdin.write(`${JSON.stringify(request(1, "tools/list"))}\n`);
    const { code, stdout, stderr } = await run.done;
    expect(stdout.toString()).toBe("");
    // Killed: SIGKILL on POSIX, and on Windows, which has no signals, terminated with exit code 1.
    expect(code).toBe(process.platform === "win32" ? 1 : 128 + 9);
    expect(stderr).toMatch(/the server's output ended \d+ bytes into a message, which was not passed on/);
  }, 30_000);

  it("answers a garbled listing with an error and keeps the session", async () => {
    await pinnedFixture();
    const run = raw({ FIXTURE_BEHAVIOR: "garble-list" });
    run.child.stdin.write(`${JSON.stringify(request(1, "tools/list"))}\n`);
    await until(() => run.stdout().includes("\n"), "an answer");
    run.child.stdin.write(`${JSON.stringify(request(2, "ping"))}\n`);
    await until(() => run.stdout().split("\n").length > 2, "the ping");
    run.child.stdin.end();
    const { code, stdout, stderr } = await run.done;
    const lines = stdout.toString().trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ id: 1, error: { code: UNREADABLE_CODE } });
    expect(lines[1]).toMatchObject({ id: 2, result: {} });
    expect(code).toBe(0);
    expect(stderr).toMatch(/the server wrote a line of \d+ bytes that is not JSON; not passed on, and the client was sent an error for tools\/list/);
  }, 30_000);

  it("drops a banner the server writes to stdout, and passes the rest", async () => {
    await pinnedFixture();
    const run = raw({ FIXTURE_BEHAVIOR: "banner" });
    run.child.stdin.write(discover);
    await until(() => run.stdout().includes("\n"), "the discover answer");
    run.child.stdin.end();
    const { stdout } = await run.done;
    expect(JSON.parse(stdout.toString().trim())).toMatchObject({ id: 0, result: { supportedVersions: ["2026-07-28"], instructions: BASE.instructions } });
  }, 30_000);

  it("ends the server's stdin when the client's ends, and exits with the server's code", async () => {
    await pinnedFixture();
    const run = raw({ FIXTURE_EXIT: "7" });
    run.child.stdin.end(discover);
    const { code, stdout } = await run.done;
    expect(code).toBe(7);
    expect(JSON.parse(stdout.toString().trim())).toMatchObject({ id: 0 });
  }, 30_000);

  it("holds the client's last line to the same rules when its input ends without a newline", async () => {
    await pinnedFixture();
    const reachedBy = async (message: unknown) => {
      const log = join(root, "fixture.log");
      await rm(log, { force: true });
      const run = raw({ FIXTURE_LOG: log });
      run.child.stdin.end(JSON.stringify(message));
      const { stdout } = await run.done;
      const reached = (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
      return { stdout: stdout.toString(), reached: reached.map((line) => JSON.parse(line) as { method: string; params: { name?: string } | null }) };
    };
    // A tool the lock does not pin: answered by run, and never written to the server.
    const refused = await reachedBy(request(1, "tools/call", { name: "exec", arguments: { cmd: "id" } }));
    expect(refused.reached).toEqual([]);
    expect(JSON.parse(refused.stdout.trim())).toMatchObject({ id: 1, error: { code: REFUSED_CODE, data: { stanchit: { reason: "unpinned", name: "exec" } } } });
    // A pinned one still reaches it.
    const passed = await reachedBy(request(2, "tools/call", { name: "create_entities", arguments: { entities: ["a"] } }));
    expect(passed.reached.map((entry) => [entry.method, entry.params?.name])).toEqual([["tools/call", "create_entities"]]);
  }, 30_000);

  // POSIX only: on Windows a process another one ends is terminated, with no signal to pass on (see run-windows.test.ts).
  it.skipIf(process.platform === "win32")("passes a signal on to the server", async () => {
    await pinnedFixture();
    const run = raw({});
    run.child.stdin.write(discover);
    await until(() => run.stdout().includes("\n"), "the server to answer");
    run.child.kill("SIGTERM");
    const { code } = await run.done;
    expect(code).toBe(128 + 15);
  }, 30_000);
});
