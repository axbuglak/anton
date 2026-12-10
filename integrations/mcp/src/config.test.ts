import { describe, expect, it } from "vitest";
import { McpError } from "./mcp-error.js";
import { parseMcpConfig, resolveEnv } from "./config.js";

const stdio = { id: "files", transport: "stdio", command: "/usr/bin/node", args: ["a"] };

describe("parseMcpConfig", () => {
  it("defaults a server to disabled and untrusted", () => {
    const [server] = parseMcpConfig({ servers: [stdio] });
    expect(server?.enabled).toBe(false);
    expect(server?.trust).toBe("untrusted");
  });

  it("rejects a relative command, unknown keys and duplicate ids", () => {
    expect(() => parseMcpConfig({ servers: [{ ...stdio, command: "node" }] })).toThrow(McpError);
    expect(() => parseMcpConfig({ servers: [{ ...stdio, extra: 1 }] })).toThrow(McpError);
    expect(() => parseMcpConfig({ servers: [stdio, stdio] })).toThrow(/duplicate/);
  });

  it("accepts only env variable NAMES, so a pasted secret fails and is not echoed", () => {
    const secret = "sk-live-abc123";
    try {
      parseMcpConfig({ servers: [{ ...stdio, env: { API_KEY: secret } }] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(McpError);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("allows https and loopback http only", () => {
    const http = { id: "web", transport: "http" };
    expect(() =>
      parseMcpConfig({ servers: [{ ...http, url: "https://x.example/mcp" }] }),
    ).not.toThrow();
    expect(() =>
      parseMcpConfig({ servers: [{ ...http, url: "http://127.0.0.1:9/mcp" }] }),
    ).not.toThrow();
    expect(() => parseMcpConfig({ servers: [{ ...http, url: "http://x.example/mcp" }] })).toThrow(
      McpError,
    );
  });
});

describe("resolveEnv", () => {
  it("copies only listed variables and fails on a missing one", () => {
    const host = { TOKEN_A: "v", OTHER: "no" };
    expect(resolveEnv({ TOKEN: "TOKEN_A" }, host)).toEqual({ TOKEN: "v" });
    expect(() => resolveEnv({ TOKEN: "MISSING" }, host)).toThrow(/TOKEN/);
  });
});

describe("config footguns", () => {
  const withEnv = (env: Record<string, string>) => ({ servers: [{ ...stdio, env }] });
  it("rejects Anton-owned source variables and loader-changing targets", () => {
    for (const source of [
      "ANTON_AUTH_MODE",
      "OBSIDIAN_VAULT_PATH",
      "BRAVE_SEARCH_API_KEY",
      "IBM_GATEWAY_API_KEY",
    ]) {
      expect(() => parseMcpConfig(withEnv({ X: source }))).toThrow(McpError);
    }
    for (const target of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"]) {
      expect(() => parseMcpConfig(withEnv({ [target]: "SOME_VAR" }))).toThrow(McpError);
    }
    expect(() => parseMcpConfig(withEnv({ X: "SOME_VAR" }))).not.toThrow();
  });

  it("rejects reserved headers", () => {
    const http = { id: "web", transport: "http", url: "https://x.example/mcp" };
    for (const header of ["Host", "content-type", "Mcp-Session-Id", "Connection"]) {
      expect(() =>
        parseMcpConfig({ servers: [{ ...http, headerEnv: { [header]: "TOK" } }] }),
      ).toThrow(McpError);
    }
    expect(() =>
      parseMcpConfig({ servers: [{ ...http, headerEnv: { Authorization: "TOK" } }] }),
    ).not.toThrow();
  });

  it("rejects URL credentials, query and fragment", () => {
    const http = { id: "web", transport: "http" };
    for (const url of [
      "https://u:p@x.example/m",
      "https://x.example/m?k=1",
      "https://x.example/m#f",
    ]) {
      expect(() => parseMcpConfig({ servers: [{ ...http, url }] })).toThrow(McpError);
    }
  });

  it("env_missing names the target, never the source", () => {
    try {
      resolveEnv({ TARGET: "SECRET_SOURCE_NAME" }, {});
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain("TARGET");
      expect((error as Error).message).not.toContain("SECRET_SOURCE_NAME");
    }
  });
});

describe("per-tool overrides (P6-02)", () => {
  const withTools = (tools: unknown) => ({ servers: [{ ...stdio, tools }] });

  it("defaults to no entries, and an entry defaults to high risk with no permissions", () => {
    expect(parseMcpConfig({ servers: [stdio] })[0]?.tools).toEqual({});
    const [server] = parseMcpConfig(withTools({ read: {} }));
    expect(server?.tools["read"]).toEqual({ risk: "high", permissions: [], enabled: true });
  });

  it("accepts a declared risk and permissions", () => {
    const [server] = parseMcpConfig(
      withTools({ read: { risk: "low", permissions: ["files.read"] } }),
    );
    expect(server?.tools["read"]).toMatchObject({ risk: "low", permissions: ["files.read"] });
  });

  it("refuses system.execute, unknown risk, unknown keys and odd tool names", () => {
    expect(() => parseMcpConfig(withTools({ r: { permissions: ["system.execute"] } }))).toThrow(
      McpError,
    );
    expect(() => parseMcpConfig(withTools({ r: { risk: "none" } }))).toThrow(McpError);
    expect(() => parseMcpConfig(withTools({ r: { approved: true } }))).toThrow(McpError);
    expect(() => parseMcpConfig(withTools({ "__proto__x/": {} }))).toThrow(McpError);
  });

  it("refuses two server ids that would share a tool id segment", () => {
    expect(() =>
      parseMcpConfig({
        servers: [
          { ...stdio, id: "a-b" },
          { ...stdio, id: "a_b" },
        ],
      }),
    ).toThrow(McpError);
  });
});
