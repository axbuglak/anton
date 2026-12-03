import { describe, expect, it } from "vitest";
import type { Clock } from "@anton/domain";
import { createToolContext, type ToolContext, type ToolLogger } from "./tool-context.js";

const CONTEXT_KEYS = ["clock", "conversationId", "logger", "runId", "signal"];

function createLogger(): ToolLogger {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function createParts(overrides: Record<string, unknown> = {}): ToolContext {
  const clock: Clock = { now: () => new Date(0) };
  return {
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: createLogger(),
    clock,
    ...overrides,
  };
}

describe("createToolContext", () => {
  it("returns exactly the five contract keys", () => {
    const context = createToolContext(createParts());

    expect(Object.keys(context).sort()).toEqual(CONTEXT_KEYS);
  });

  it("drops extra keys such as db, secrets, registry and policy", () => {
    const smuggled = { db: {}, secrets: { key: "x" }, registry: {}, policy: {} };

    const context = createToolContext(createParts(smuggled));

    expect(Object.keys(context).sort()).toEqual(CONTEXT_KEYS);
    for (const name of Object.keys(smuggled)) {
      expect(name in context).toBe(false);
    }
  });

  it("returns a frozen object", () => {
    const context = createToolContext(createParts());

    expect(Object.isFrozen(context)).toBe(true);
    expect(() => {
      (context as { runId: string }).runId = "run_2";
    }).toThrow(TypeError);
  });

  it("keeps the signal identity and its abort state", () => {
    const controller = new AbortController();
    const context = createToolContext(createParts({ signal: controller.signal }));

    expect(context.signal).toBe(controller.signal);
    expect(context.signal.aborted).toBe(false);

    controller.abort();

    expect(context.signal.aborted).toBe(true);
  });

  it("exposes only the declared logger members of a pino-like logger", () => {
    const calls: string[] = [];
    const pinoLike = {
      level: "info",
      transport: { target: "pino-pretty" },
      bindings: () => ({ secret: "x" }),
      child: () => pinoLike,
      debug: () => calls.push("debug"),
      info: () => calls.push("info"),
      warn: () => calls.push("warn"),
      error: () => calls.push("error"),
    };

    const context = createToolContext(createParts({ logger: pinoLike }));

    expect(Object.keys(context.logger).sort()).toEqual(["debug", "error", "info", "warn"]);
    for (const hidden of ["level", "transport", "bindings", "child"]) {
      expect(hidden in context.logger).toBe(false);
    }
    context.logger.debug({}, "a");
    context.logger.info({}, "b");
    context.logger.warn({}, "c");
    context.logger.error({}, "d");
    expect(calls).toEqual(["debug", "info", "warn", "error"]);
  });

  it("freezes the logger facade, so a tool cannot overwrite info", () => {
    const calls: string[] = [];
    const logger: ToolLogger = {
      debug() {},
      info: () => calls.push("original"),
      warn() {},
      error() {},
    };
    const context = createToolContext(createParts({ logger }));

    expect(Object.isFrozen(context.logger)).toBe(true);
    expect(() => {
      (context.logger as { info: unknown }).info = () => calls.push("hijacked");
    }).toThrow(TypeError);
    context.logger.info({}, "x");
    expect(calls).toEqual(["original"]);
  });

  it("keeps the logger's own `this`, so a method that needs it still works", () => {
    const seen: unknown[] = [];
    const logger = {
      prefix: "p",
      debug() {},
      info(this: { prefix: string }) {
        seen.push(this.prefix);
      },
      warn() {},
      error() {},
    };
    const context = createToolContext(createParts({ logger }));

    context.logger.info({}, "x");

    expect(seen).toEqual(["p"]);
  });

  it("keeps calling the original method when the caller replaces it after creation", () => {
    const calls: string[] = [];
    const logger = {
      debug() {},
      info: () => calls.push("original"),
      warn() {},
      error() {},
    };
    const context = createToolContext(createParts({ logger }));

    logger.info = () => calls.push("replaced");
    context.logger.info({}, "x");

    expect(calls).toEqual(["original"]);
  });

  it("exposes only `now` of the clock and freezes it", () => {
    const clock = { now: () => new Date(5), zone: "UTC", set: () => undefined };

    const context = createToolContext(createParts({ clock }));

    expect(Object.keys(context.clock)).toEqual(["now"]);
    expect("zone" in context.clock).toBe(false);
    expect("set" in context.clock).toBe(false);
    expect(context.clock.now()).toEqual(new Date(5));
    expect(Object.isFrozen(context.clock)).toBe(true);
    expect(() => {
      (context.clock as { now: unknown }).now = () => new Date(9);
    }).toThrow(TypeError);
  });

  it("does not mutate the input object", () => {
    const parts = createParts({ db: {} });
    const keysBefore = Object.keys(parts).sort();

    createToolContext(parts);

    expect(Object.isFrozen(parts)).toBe(false);
    expect(Object.keys(parts).sort()).toEqual(keysBefore);
  });
});
