import { describe, expect, it } from "vitest";
import { configuredScopes, variableTargets } from "../src/config/access";
import { configuredServers } from "../src/config/project";

describe("the scopes a config asks for", () => {
  it("are read where each client reads them, and nowhere else", () => {
    expect(configuredScopes("claude-code", { oauth: { scopes: "repo read:org repo" } })).toEqual(["read:org", "repo"]);
    expect(configuredScopes("gemini-cli", { oauth: { scopes: ["https://www.googleapis.com/auth/drive"] } })).toEqual(["https://www.googleapis.com/auth/drive"]);
    expect(configuredScopes("cursor", { auth: { CLIENT_ID: "x", scopes: ["read", "write"] } })).toEqual(["read", "write"]);
    expect(configuredScopes("codex", { scopes: ["mcp:tools"] })).toEqual(["mcp:tools"]);
    expect(configuredScopes("cursor", { oauth: { scopes: ["read"] } })).toEqual([]);
    expect(configuredScopes("zed", { oauth: { scopes: ["read"] }, scopes: ["read"] })).toEqual([]);
  });

  it("are only names: no placeholder, nothing with a line break, and a bounded list", () => {
    expect(configuredScopes("codex", { scopes: ["${SCOPE}", "a b", "ok", 'q"uote', 7, "x".repeat(201), "line\nbreak"] })).toEqual(["ok"]);
    expect(configuredScopes("codex", { scopes: Array.from({ length: 300 }, (_, index) => `s${index}`) })).toHaveLength(100);
    for (const entry of [null, "text", [], { scopes: null }, { scopes: {} }]) expect(configuredScopes("codex", entry)).toEqual([]);
  });

  it("do not stop a Claude Code server that names them being read", () => {
    const text = JSON.stringify({ mcpServers: { github: { type: "http", url: "https://mcp.github.example/mcp", oauth: { clientId: "id", scopes: "repo read:org" } } } });
    expect(configuredServers("claude-code", ".mcp.json", text, "project")).toMatchObject({ servers: [{ name: "github" }], skipped: [] });
  });
});

describe("where a server's variables point", () => {
  const address = (value: string, name = "DATABASE_URL") => variableTargets({ [name]: value })[0]?.address;

  it("says the host, the port and the database, and never who or with what", () => {
    expect(address("postgres://app:hunter2@prod-db.internal:5432/orders?sslmode=require&password=x")).toBe("postgres://prod-db.internal:5432/orders");
    expect(address("mongodb+srv://u:p@cluster0.ab1cd.mongodb.net/shop")).toBe("mongodb+srv://cluster0.ab1cd.mongodb.net/shop");
    expect(address("mongodb://u:p@a.internal:27017,b.internal:27017/shop")).toBe("mongodb://a.internal:27017,b.internal:27017/shop");
    expect(address("redis://:secret@cache:6379/0")).toBe("redis://cache:6379/0");
    expect(address("postgres://localhost/dev")).toBe("postgres://localhost/dev");
    expect(address("mysql://root:p%40ss@[2001:db8::1]:3306/app")).toBe("mysql://[2001:db8::1]:3306/app");
  });

  it("drops a web address's path, where services put tokens", () => {
    expect(address("https://hooks.slack.com/services/T0/B0/abcdef", "SLACK_WEBHOOK_URL")).toBe("https://hooks.slack.com");
    expect(address("https://acme.atlassian.net/wiki", "CONFLUENCE_URL")).toBe("https://acme.atlassian.net");
  });

  it("leaves a value out whole when part of a password could be taken for a host or a name", () => {
    const written = ["postgres://app:12/34@prod/orders", "postgres://app:12#34@prod/orders", "postgres://app:12?34@prod/orders", "postgres://app:pa/ss@prod/orders", "redis://s3cretpassword", "postgres://app:hunter2", "postgres://prod db/orders"];
    for (const value of written) expect(address(value), value).toBeUndefined();
  });

  it("never lets any part of a password through, whatever it holds", () => {
    const marker = "Zq9";
    for (const symbol of [..."/?#@:[]%&=+$,;!*'()|\\^`{}<>\" ", "//", "://", "@@", "/@", "#/"]) {
      for (const password of [`${marker}${symbol}${marker}`, `${symbol}${marker}`, `${marker}${symbol}`, `1${symbol}${marker}`]) {
        const found = address(`postgres://app:${password}@prod-db.internal:5432/orders`);
        expect(found === undefined || found === "postgres://prod-db.internal:5432/orders", `${password} gave ${found}`).toBe(true);
      }
    }
  });

  it("reads a host in a variable of its own, with its port and database beside it", () => {
    expect(variableTargets({ PGHOST: "Prod-DB.internal", PGPORT: "5433", PGDATABASE: "orders", PGUSER: "app", PGPASSWORD: "hunter2" })).toEqual([{ variable: "PGHOST", address: "prod-db.internal:5433/orders" }]);
    expect(variableTargets({ DB_HOST: "db.internal", DB_NAME: "shop" })).toEqual([{ variable: "DB_HOST", address: "db.internal/shop" }]);
  });

  it("says nothing of a placeholder, a plain value, a file or a scheme it does not know", () => {
    expect(variableTargets({ DATABASE_URL: "${DATABASE_URL}", A: "postgres://${USER}@db.internal/x", API_KEY: "sk-live-aaaaaaaaaaaaaaaaaaaaaaaa", LOG: "debug", F: "file:///etc/passwd", X: "vault://kv/secret", PGHOST: "$HOST" })).toEqual([]);
  });

  it("does not send a host or a name that reads as a credential", () => {
    const token = ["ghp", "a".repeat(36)].join("_");
    expect(address(`postgres://db.internal/${token}`)).toBeUndefined();
    expect(address(`https://${token}`, "SERVICE_URL")).toBeUndefined();
  });
});
