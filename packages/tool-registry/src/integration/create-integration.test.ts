import { createInMemorySyncCursorStore, scopeSyncCursors } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { IntegrationConfigError } from "./config-error.js";
import { createIntegration } from "./create-integration.js";
import { IntegrationError } from "./integration-error.js";
import type { IntegrationBehavior, IntegrationEventBus } from "./integration.js";
import { createToolSet } from "./tool-set.js";

const NOW = new Date("2026-12-11T10:00:00.000Z");
const clock = { now: () => NOW };

function build(
  behavior: Partial<IntegrationBehavior> = {},
  config: unknown = { token: "tok-canary-123456" },
) {
  return createIntegration({
    id: "demo",
    displayName: "Demo",
    configSchema: z.strictObject({ token: z.string().min(8) }),
    config,
    clock,
    build: () => ({ tools: createToolSet([]), permissions: [], ...behavior }),
  });
}

describe("createIntegration: config", () => {
  it("rejects a bad config naming fields only, never a value", () => {
    let caught: unknown;
    try {
      build({}, { token: "x", other: "secret-canary-999" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IntegrationConfigError);
    const text = JSON.stringify(caught, Object.getOwnPropertyNames(caught));
    expect(text).not.toContain("secret-canary-999");
    expect(text).not.toContain('"x"');
    expect((caught as IntegrationConfigError).paths).toContain("token");
  });

  it("collapses a free-form key into a wildcard so a key never names a secret", () => {
    const integration = () =>
      createIntegration({
        id: "demo",
        displayName: "Demo",
        configSchema: z.object({ env: z.record(z.string(), z.number()) }),
        config: { env: { "SECRET-KEY-canary": "no" } },
        clock,
        build: () => ({ tools: createToolSet([]), permissions: [] }),
      });
    expect(integration).toThrow(IntegrationConfigError);
    try {
      integration();
    } catch (error) {
      expect(JSON.stringify((error as IntegrationConfigError).paths)).not.toContain("canary");
    }
  });
});

describe("createIntegration: lifecycle", () => {
  it("serializes a stop issued during a slow start", async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const integration = build({
      start: () =>
        new Promise<void>((resolve) => {
          order.push("start-begin");
          release = () => {
            order.push("start-end");
            resolve();
          };
        }),
      stop: () => {
        order.push("stop");
      },
    });
    const starting = integration.start();
    const stopping = integration.stop();
    await vi.waitFor(() => {
      expect(order).toEqual(["start-begin"]);
    });
    release();
    await Promise.all([starting, stopping]);
    expect(order).toEqual(["start-begin", "start-end", "stop"]);
    expect(integration.state).toBe("stopped");
  });

  it("a failed start becomes error health with a closed code and releases what it opened", async () => {
    const stop = vi.fn();
    const integration = build({
      start: () => {
        throw new IntegrationError("connect_failed");
      },
      stop,
    });
    await expect(integration.start()).resolves.toBeUndefined();
    expect(integration.state).toBe("stopped");
    expect(integration.health()).toMatchObject({ status: "error", errorCode: "connect_failed" });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("maps an unknown thrown value to start_failed and never reads its message", async () => {
    const integration = build({
      start: () => {
        throw new Error("https://api.example/bot123456:SECRET-canary");
      },
    });
    await integration.start();
    const report = integration.health();
    expect(report.errorCode).toBe("start_failed");
    expect(JSON.stringify(report)).not.toContain("SECRET-canary");
  });

  it("a failed stop is stop_failed health and the integration is stopped anyway", async () => {
    const integration = build({
      stop: () => {
        throw new Error("disk path /home/user/secret-canary");
      },
    });
    await integration.start();
    await integration.stop();
    expect(integration.state).toBe("stopped");
    expect(integration.health()).toMatchObject({ status: "error", errorCode: "stop_failed" });
    await integration.start();
    expect(integration.health().status).toBe("ok");
  });

  it("subscribes to events while running and unsubscribes on stop, repeatedly", async () => {
    const unsubscribed: string[] = [];
    const handlers = new Map<string, (event: never, ctx: unknown) => unknown>();
    const events: IntegrationEventBus = {
      subscribe: (type, handler) => {
        handlers.set(type, handler);
        return () => {
          handlers.delete(type);
          unsubscribed.push(type);
        };
      },
    };
    const seen: string[] = [];
    const integration = createIntegration({
      id: "demo",
      displayName: "Demo",
      configSchema: z.strictObject({}),
      config: {},
      clock,
      events,
      build: () => ({
        tools: createToolSet([]),
        permissions: [],
        subscriptions: [
          {
            type: "demo.event",
            handle: (event) => {
              seen.push(event.id);
            },
          },
        ],
      }),
    });
    expect(handlers.size).toBe(0);
    await integration.start();
    await integration.start();
    expect(handlers.size).toBe(1);
    await handlers.get("demo.event")?.({ id: "e1" } as never, {});
    expect(seen).toEqual(["e1"]);
    await integration.stop();
    expect(handlers.size).toBe(0);
    expect(unsubscribed).toEqual(["demo.event"]);
    await integration.stop();
    expect(unsubscribed).toEqual(["demo.event"]);
    await integration.start();
    expect(handlers.size).toBe(1);
  });
});

describe("createIntegration: health", () => {
  it("re-validates what a behavior reports: free text and bad codes cannot get out", () => {
    const integration = build({
      health: () =>
        ({
          status: "degraded",
          errorCode: "ECONNREFUSED 10.0.0.5 token=abc",
          detail: {
            state: "Not A Word!",
            circuit: "weird",
            inFlightCalls: -4,
            failedAttempts: 1.5,
          },
        }) as never,
    });
    const report = integration.health();
    expect(report.errorCode).toBe("internal_error");
    expect(report.detail).toBeNull();
    expect(JSON.stringify(report)).not.toContain("ECONNREFUSED");
  });

  it("a throwing health function is error health, not an exception", () => {
    const integration = build({
      health: () => {
        throw new Error("boom");
      },
    });
    expect(integration.health()).toMatchObject({ status: "error", errorCode: "internal_error" });
  });

  it("an ok report cannot carry an error code and the time comes from the clock", () => {
    const report = build({
      health: () => ({ status: "ok", errorCode: "timeout", detail: null }),
    }).health();
    expect(report).toEqual({
      status: "ok",
      errorCode: null,
      checkedAt: NOW.toISOString(),
      detail: null,
    });
  });

  it("a failing probe degrades a healthy integration and a later good probe clears it", async () => {
    let fail = true;
    const integration = build({
      probe: () => (fail ? Promise.reject(new IntegrationError("timeout")) : Promise.resolve()),
    });
    await integration.start();
    expect(await integration.healthCheck()).toMatchObject({
      status: "degraded",
      errorCode: "timeout",
    });
    fail = false;
    expect((await integration.healthCheck()).status).toBe("ok");
  });

  it("does not probe a stopped integration", async () => {
    const probe = vi.fn(() => Promise.resolve());
    const integration = build({ probe });
    await integration.healthCheck();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("createIntegration: cursors", () => {
  it("hands the behavior only its own cursors, and they survive a stop", async () => {
    const store = createInMemorySyncCursorStore();
    const scoped = scopeSyncCursors(store, "demo", () => NOW);
    let held: ReturnType<typeof scopeSyncCursors> | undefined;
    const integration = createIntegration({
      id: "demo",
      displayName: "Demo",
      configSchema: z.strictObject({}),
      config: {},
      clock,
      cursors: scoped,
      build: (_config, context) => {
        held = context.cursors;
        return { tools: createToolSet([]), permissions: [], cursors: ["updates"] };
      },
    });
    held?.set("updates", "41");
    await integration.start();
    await integration.stop();
    expect(held?.get("updates")).toBe("41");
    expect(store.get("demo", "updates")?.cursorValue).toBe("41");
    expect(integration.cursors).toEqual(["updates"]);
  });
});

describe("createIntegration: timeouts and logging (review fixes)", () => {
  function timed(behavior: Partial<IntegrationBehavior>, logs: unknown[] = []) {
    return createIntegration({
      id: "demo",
      displayName: "Demo",
      configSchema: z.strictObject({}),
      config: {},
      clock,
      operationTimeoutMs: 1_000,
      logger: { warn: (fields) => void logs.push(fields) },
      build: () => ({ tools: createToolSet([]), permissions: [], ...behavior }),
    });
  }

  it("a never-settling probe times out, the queue moves on and stop still runs", async () => {
    vi.useFakeTimers();
    try {
      const integration = timed({ probe: () => new Promise<void>(() => undefined) });
      await integration.start();
      const check = integration.healthCheck();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await check).toMatchObject({ status: "degraded", errorCode: "probe_timeout" });
      const stopping = integration.stop();
      await vi.advanceTimersByTimeAsync(0);
      await stopping;
      expect(integration.state).toBe("stopped");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hung start is start_timeout and a hung stop is stop_timeout, so shutdown cannot hang", async () => {
    vi.useFakeTimers();
    try {
      const hungStart = timed({ start: () => new Promise<void>(() => undefined) });
      const starting = hungStart.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await starting;
      expect(hungStart.health()).toMatchObject({ status: "error", errorCode: "start_timeout" });

      const hungStop = timed({ stop: () => new Promise<void>(() => undefined) });
      await hungStop.start();
      const stopping = hungStop.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      expect(hungStop.health()).toMatchObject({ status: "error", errorCode: "stop_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs the error class and the closed code, never the message, including a stop failure during a failed start", async () => {
    const logs: unknown[] = [];
    const integration = timed(
      {
        start: () => {
          throw new Error("token=SECRET-canary-1 https://x");
        },
        stop: () => {
          throw new TypeError("path /home/u/SECRET-canary-2");
        },
      },
      logs,
    );
    await integration.start();
    const text = JSON.stringify(logs);
    expect(text).not.toContain("SECRET-canary");
    expect(logs).toEqual([
      expect.objectContaining({ operation: "start", errorClass: "Error", code: "start_failed" }),
      expect.objectContaining({ operation: "stop", errorClass: "TypeError", code: "stop_failed" }),
    ]);
  });
});
