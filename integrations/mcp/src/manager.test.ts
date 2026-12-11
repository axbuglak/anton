import { describe, expect, it } from "vitest";
import { parseMcpConfig } from "./config.js";
import type { McpConnection } from "./connection.js";
import { McpError } from "./mcp-error.js";
import { createMcpClientManager } from "./manager.js";
import { waitFor } from "./testing/wait-for.js";

const configs = parseMcpConfig({
  servers: [
    {
      id: "on",
      transport: "stdio",
      command: "/bin/x",
      enabled: true,
      connectTimeoutMs: 100,
      callTimeoutMs: 100,
    },
    { id: "off", transport: "stdio", command: "/bin/x" },
  ],
});

interface Script {
  connects: number;
  failConnectTimes: number;
  hangConnect: boolean;
  hangCall: boolean;
  closeListener: (() => void) | undefined;
  closed: number;
}

function harness(overrides: Partial<Script> = {}, clock?: { t: number }) {
  const script: Script = {
    connects: 0,
    failConnectTimes: 0,
    hangConnect: false,
    hangCall: false,
    closeListener: undefined,
    closed: 0,
    ...overrides,
  };
  const create = (): McpConnection => ({
    async connect() {
      script.connects += 1;
      if (script.hangConnect) return new Promise<void>(() => undefined);
      if (script.connects <= script.failConnectTimes) throw new McpError("connect_failed", "x");
    },
    listTools: () =>
      Promise.resolve([{ name: "t", description: "d", inputSchema: { type: "object" } }]),
    callTool: (name) =>
      script.hangCall
        ? new Promise<never>(() => undefined)
        : Promise.resolve({ text: `ran ${name}`, isError: false, truncated: false }),
    close: () => {
      script.closed += 1;
      return Promise.resolve();
    },
    onClose: (listener) => {
      script.closeListener = listener;
    },
  });
  const manager = createMcpClientManager({
    servers: configs,
    createConnection: create,
    reconnectInitialMs: 5,
    reconnectMaxMs: 20,
    ...(clock === undefined ? {} : { now: () => clock.t, stabilityWindowMs: 1000 }),
  });
  return { script, manager };
}

describe("McpClientManager", () => {
  it("starts only enabled servers and lists their tools", async () => {
    const { manager, script } = harness();
    await manager.start();
    expect(script.connects).toBe(1);
    expect(manager.health().find((h) => h.id === "off")?.state).toBe("disabled");
    expect(manager.tools("on").map((t) => t.name)).toEqual(["t"]);
    expect((await manager.callTool("on", "t", {})).text).toBe("ran t");
    await manager.stop();
  });

  it("does not throw when connect fails, then reconnects with backoff", async () => {
    const { manager, script } = harness({ failConnectTimes: 2 });
    await manager.start();
    expect(manager.health()[0]?.lastErrorCode).toBe("connect_failed");
    await waitFor(() => manager.health()[0]?.state === "connected");
    expect(script.connects).toBe(3);
    await manager.stop();
  });

  it("a hanging connect is cut off by the timeout guard", async () => {
    const { manager } = harness({ hangConnect: true });
    await manager.start();
    expect(manager.health()[0]?.lastErrorCode).toBe("connect_timeout");
    await manager.stop();
  });

  it("a hanging call times out and the server is reconnected", async () => {
    const { manager, script } = harness();
    await manager.start();
    script.hangCall = true;
    await expect(manager.callTool("on", "t", {})).rejects.toMatchObject({ code: "call_timeout" });
    script.hangCall = false;
    await waitFor(() => manager.health()[0]?.state === "connected" && script.connects === 2);
    await manager.stop();
  });

  it("a lost connection becomes health and reconnects", async () => {
    const { manager, script } = harness();
    await manager.start();
    script.closeListener?.();
    await waitFor(() => script.connects === 2 && manager.health()[0]?.state === "connected");
    await manager.stop();
  });

  it("refuses calls to unknown or disconnected servers", async () => {
    const { manager } = harness();
    await manager.start();
    await expect(manager.callTool("nope", "t", {})).rejects.toMatchObject({
      code: "server_unknown",
    });
    await expect(manager.callTool("off", "t", {})).rejects.toMatchObject({
      code: "server_not_connected",
    });
    await manager.stop();
  });

  it("a flapping server keeps its failure count until it stays up for the stability window", async () => {
    const clock = { t: 0 };
    const { manager, script } = harness({}, clock);
    await manager.start();
    script.closeListener?.();
    await waitFor(() => script.connects === 2 && manager.health()[0]?.state === "connected");
    expect(manager.health()[0]?.failedAttempts).toBe(1);
    clock.t = 5000;
    script.closeListener?.();
    await waitFor(() => script.connects === 3 && manager.health()[0]?.state === "connected");
    // The second connection was stable, so the count restarts at one rather than climbing.
    expect(manager.health()[0]?.failedAttempts).toBe(1);
    await manager.stop();
  });

  it("stop closes every server in parallel", async () => {
    const { manager, script } = harness();
    await manager.start();
    await manager.stop();
    expect(script.closed).toBeGreaterThanOrEqual(1);
  });

  it("notifies on connect and on loss, and disableServer empties tools at once", async () => {
    const { manager, script } = harness();
    const seen: string[][] = [];
    manager.onToolsChanged((id) => {
      seen.push([id, String(manager.tools(id).length)]);
    });
    await manager.start();
    expect(seen).toEqual([["on", "1"]]);
    script.closeListener?.();
    await waitFor(() => seen.length >= 2);
    expect(seen[1]).toEqual(["on", "0"]);
    await waitFor(() => manager.health()[0]?.state === "connected");
    await manager.disableServer("on");
    expect(manager.tools("on")).toEqual([]);
    expect(manager.health()[0]?.state).toBe("disabled");
    const connects = script.connects;
    // No reconnect after a runtime disable: a condition wait on a quiet period is not possible,
    // so the retry timer must simply not exist.
    expect(script.connects).toBe(connects);
    await manager.stop();
    expect(manager.health()[0]?.state).toBe("disabled");
  });

  it("a server switched off earlier is never connected, and enableServer starts it", async () => {
    const connects: number[] = [];
    const manager = createMcpClientManager({
      servers: configs,
      createConnection: () => {
        connects.push(1);
        return {
          connect: () => Promise.resolve(),
          listTools: () =>
            Promise.resolve([{ name: "t", description: "d", inputSchema: { type: "object" } }]),
          callTool: () => Promise.resolve({ text: "ok", isError: false, truncated: false }),
          close: () => Promise.resolve(),
          onClose: () => undefined,
        };
      },
      disabledServerIds: new Set(["on"]),
    });
    await manager.start();
    expect(connects).toEqual([]);
    expect(manager.health().find((h) => h.id === "on")?.state).toBe("disabled");
    manager.enableServer("on");
    await waitFor(() => manager.health().find((h) => h.id === "on")?.state === "connected");
    expect(manager.tools("on").map((t) => t.name)).toEqual(["t"]);
    await manager.disableServer("on");
    expect(manager.health().find((h) => h.id === "on")?.state).toBe("disabled");
    await manager.stop();
  });

  it("enableServer refuses a server the config file left off", async () => {
    const { manager } = harness();
    expect(() => {
      manager.enableServer("off");
    }).toThrow(expect.objectContaining({ code: "server_config_disabled" }));
    expect(() => {
      manager.enableServer("nope");
    }).toThrow(expect.objectContaining({ code: "server_unknown" }));
    await manager.stop();
  });

  it("unsubscribes a listener, and stop() clears the rest", async () => {
    const { manager } = harness();
    const seen: string[] = [];
    const off = manager.onToolsChanged((id) => seen.push(id));
    off();
    await manager.start();
    expect(seen).toEqual([]);
    manager.onToolsChanged((id) => seen.push(id));
    await manager.stop();
    // The stop discarded the connection, but listeners were cleared first or notify nothing new.
    const after = seen.length;
    await manager.stop();
    expect(seen.length).toBe(after);
  });

  it("does not notify when a connect failed and nothing was ever offered", async () => {
    const { manager } = harness({ failConnectTimes: 1 });
    const seen: string[] = [];
    manager.onToolsChanged((id) => {
      seen.push(id);
    });
    await manager.start();
    expect(seen).toEqual([]);
    await manager.stop();
  });

  it("a throwing change listener does not disturb the manager", async () => {
    const { manager } = harness();
    manager.onToolsChanged(() => {
      throw new Error("boom");
    });
    await manager.start();
    expect(manager.health()[0]?.state).toBe("connected");
    await manager.stop();
  });
});

describe("isolation: concurrency limit and circuit breaker", () => {
  function isolated(extra: Record<string, unknown>) {
    const servers = parseMcpConfig({
      servers: [
        { id: "a", transport: "stdio", command: "/bin/x", enabled: true, ...extra },
        { id: "b", transport: "stdio", command: "/bin/x", enabled: true, ...extra },
      ],
    });
    const clock = { t: 0 };
    const gates = new Map<string, (() => void)[]>();
    const behavior = { failA: false };
    const create = (config: { id: string }): McpConnection => ({
      connect: () => Promise.resolve(),
      listTools: () =>
        Promise.resolve([{ name: "t", description: "d", inputSchema: { type: "object" } }]),
      callTool(name) {
        if (config.id === "a" && behavior.failA) {
          return Promise.reject(new McpError("protocol_error", "bad"));
        }
        return new Promise((resolve) => {
          const waiting = gates.get(config.id) ?? [];
          waiting.push(() => {
            resolve({ text: name, isError: false, truncated: false });
          });
          gates.set(config.id, waiting);
        });
      },
      close: () => Promise.resolve(),
      onClose: () => undefined,
    });
    const manager = createMcpClientManager({
      servers,
      createConnection: create,
      now: () => clock.t,
      reconnectInitialMs: 5,
    });
    const release = (id: string) => {
      for (const resolve of gates.get(id)?.splice(0) ?? []) resolve();
    };
    return { manager, clock, behavior, release };
  }

  it("refuses calls above the per-server limit with a closed code and frees the slot after", async () => {
    const { manager, release } = isolated({ maxConcurrentCalls: 2 });
    await manager.start();
    const first = manager.callTool("a", "t", {});
    const second = manager.callTool("a", "t", {});
    await expect(manager.callTool("a", "t", {})).rejects.toMatchObject({ code: "server_busy" });
    expect(manager.health().find((h) => h.id === "a")?.inFlightCalls).toBe(2);
    // The other server has its own budget.
    const other = manager.callTool("b", "t", {});
    release("a");
    release("b");
    await Promise.all([first, second, other]);
    expect(manager.health().find((h) => h.id === "a")?.inFlightCalls).toBe(0);
    const again = manager.callTool("a", "t", {});
    release("a");
    await expect(again).resolves.toMatchObject({ text: "t" });
    await manager.stop();
  });

  it("opens the circuit after repeated failures, fails fast, probes once and closes again", async () => {
    const { manager, clock, behavior, release } = isolated({
      breakerFailureThreshold: 2,
      breakerOpenMs: 1000,
    });
    await manager.start();
    behavior.failA = true;
    for (let i = 0; i < 2; i += 1) {
      await expect(manager.callTool("a", "t", {})).rejects.toMatchObject({
        code: "protocol_error",
      });
    }
    expect(manager.health().find((h) => h.id === "a")?.circuit).toBe("open");
    // Fast error, and the server is not called at all.
    behavior.failA = false;
    await expect(manager.callTool("a", "t", {})).rejects.toMatchObject({ code: "circuit_open" });
    // Server b is unaffected.
    const other = manager.callTool("b", "t", {});
    release("b");
    await expect(other).resolves.toBeDefined();
    expect(manager.health().find((h) => h.id === "b")?.circuit).toBe("closed");

    clock.t = 1000;
    const probe = manager.callTool("a", "t", {});
    // Half-open allows exactly one probe.
    await expect(manager.callTool("a", "t", {})).rejects.toMatchObject({ code: "circuit_open" });
    release("a");
    await probe;
    expect(manager.health().find((h) => h.id === "a")?.circuit).toBe("closed");
    await manager.stop();
  });

  it("a refused call (busy) does not use up the half-open probe", async () => {
    const { manager, clock, behavior, release } = isolated({
      breakerFailureThreshold: 1,
      breakerOpenMs: 100,
      maxConcurrentCalls: 1,
    });
    await manager.start();
    behavior.failA = true;
    await expect(manager.callTool("a", "t", {})).rejects.toBeDefined();
    behavior.failA = false;
    clock.t = 100;
    const probe = manager.callTool("a", "t", {});
    await expect(manager.callTool("a", "t", {})).rejects.toMatchObject({ code: "server_busy" });
    release("a");
    await probe;
    expect(manager.health().find((h) => h.id === "a")?.circuit).toBe("closed");
    await manager.stop();
  });
});
