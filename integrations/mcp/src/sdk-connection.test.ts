import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseMcpConfig } from "./config.js";
import type { McpServerConfig } from "./config.js";
import { createMcpClientManager } from "./manager.js";
import type { McpClientManager } from "./manager.js";
import { MAX_TOOL_NAME_LENGTH, createSdkConnection, isAcceptableTool } from "./sdk-connection.js";
import { waitFor } from "./testing/wait-for.js";

const FIXTURE = fileURLToPath(new URL("../test/fixtures/fake-mcp-server.mjs", import.meta.url));
const HOST_ENV = {
  PATH: "/usr/bin",
  HOME: "/home/x",
  SECRET_TOKEN: "super-secret-value",
  ALLOWED: "yes",
};

function config(mode: string, extra: Record<string, unknown> = {}): McpServerConfig[] {
  return parseMcpConfig({
    servers: [
      {
        id: "fake",
        transport: "stdio",
        command: process.execPath,
        args: [FIXTURE, mode],
        enabled: true,
        connectTimeoutMs: 3000,
        callTimeoutMs: 500,
        ...extra,
      },
    ],
  });
}

let manager: McpClientManager | undefined;
afterEach(async () => {
  await manager?.stop();
  manager = undefined;
});

function build(servers: McpServerConfig[]): McpClientManager {
  manager = createMcpClientManager({
    servers,
    createConnection: (c) => createSdkConnection(c, { hostEnv: HOST_ENV }),
    reconnectInitialMs: 20,
    reconnectMaxMs: 50,
  });
  return manager;
}

describe("real stdio fixture server", () => {
  it("connects, discovers tools and calls one", async () => {
    const m = build(config("ok"));
    await m.start();
    expect(m.tools("fake").map((t) => t.name)).toEqual(["echo", "env_keys"]);
    const result = await m.callTool("fake", "echo", { text: "hi" });
    expect(result).toMatchObject({ text: "hi", isError: false });
  });

  it("passes only the listed variables to the child", async () => {
    const m = build(config("ok", { env: { MY_TOKEN: "SECRET_TOKEN" } }));
    await m.start();
    const { text } = await m.callTool("fake", "env_keys", {});
    expect(text.split(",")).toEqual(
      ["MY_TOKEN"].concat(text.split(",").filter((k) => k !== "MY_TOKEN")).sort(),
    );
    expect(text).not.toMatch(/\b(PATH|HOME|ALLOWED|SECRET_TOKEN)\b/);
    expect(text).not.toContain("super-secret-value");
  });

  it("caps output and marks it truncated", async () => {
    const m = build(config("big", { maxOutputChars: 200 }));
    await m.start();
    const result = await m.callTool("fake", "echo", {});
    expect(result.text.length).toBeLessThanOrEqual(200);
    expect(result.truncated).toBe(true);
  });

  it("a server that exits at start is a health state, not a crash", async () => {
    const m = build(config("exit-on-start"));
    await m.start();
    expect(m.health()[0]?.state).toBe("reconnecting");
    expect(m.health()[0]?.lastErrorCode).toBeDefined();
  });

  it("a server that crashes during a call fails the call and reconnects", async () => {
    const m = build(config("crash-on-call"));
    await m.start();
    await expect(m.callTool("fake", "echo", {})).rejects.toBeInstanceOf(Error);
    await waitFor(() => m.health()[0]?.state === "connected");
  });

  it("a server that hangs on a call times out", async () => {
    const m = build(config("hang-on-call"));
    await m.start();
    await expect(m.callTool("fake", "echo", {})).rejects.toMatchObject({ code: "call_timeout" });
  });

  it("a missing referenced env variable fails the connect without leaking values", async () => {
    const m = build(config("ok", { env: { X: "NOT_SET_ANYWHERE" } }));
    await m.start();
    expect(m.health()[0]?.lastErrorCode).toBe("env_missing");
  });
});

describe("tool limits", () => {
  it("drops tools with bad names or oversized schemas", () => {
    const ok = { name: "good_tool", inputSchema: { type: "object" } };
    expect(isAcceptableTool(ok)).toBe(true);
    expect(isAcceptableTool({ ...ok, name: "a".repeat(MAX_TOOL_NAME_LENGTH + 1) })).toBe(false);
    expect(isAcceptableTool({ ...ok, name: "bad name\u200b" })).toBe(false);
    expect(isAcceptableTool({ ...ok, inputSchema: { d: "x".repeat(20_000) } })).toBe(false);
  });
});
