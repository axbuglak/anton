import type { Clock, JsonObject, JsonValue } from "@anton/domain";
import { ToolOutputError } from "@anton/tool-registry";
import type {
  ToolContext,
  ToolImplementation,
  ToolLogger,
  ValidatedInput,
} from "@anton/tool-registry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManualScheduler } from "../testing/manual-scheduler.js";
import type { ManualScheduler } from "../testing/manual-scheduler.js";
import { countAbandonedExecutions, runToolWithLimits } from "./execute-with-limits.js";
import type { LimitedExecutionResult, RunToolWithLimitsArgs } from "./execute-with-limits.js";
import { createSingleUse } from "./single-use.js";

const TIMEOUT_MS = 5_000;
const SECRET = "sk-test-SENTINEL-0123456789";
const VALIDATED = { text: "hi" } as unknown as ValidatedInput;

interface LogLine {
  readonly level: string;
  readonly fields: JsonObject;
  readonly message: string;
}

function createLoggerSpy(): { logger: ToolLogger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at =
    (level: string) =>
    (fields: JsonObject, message: string): void => {
      lines.push({ level, fields, message });
    };
  return {
    lines,
    logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
  };
}

/** A clock that fails the test when read: the module may only use the injected one for time. */
function createTickingClock(): Clock & { readonly reads: () => number } {
  let reads = 0;
  return {
    now: () => {
      reads += 1;
      return new Date("2026-01-02T03:04:05.000Z");
    },
    reads: () => reads,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function implementationOf(
  execute: (input: ValidatedInput, context: ToolContext) => Promise<JsonValue>,
): ToolImplementation & { readonly spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(execute);
  return {
    parseInput: () => ({ ok: true, value: VALIDATED }),
    execute: (input, context) => spy(input, context),
    spy,
  };
}

/** `Promise.reject` demands an Error, and these tests also throw strings and null. */
function rejectWith(reason: unknown): Promise<JsonValue> {
  const pending = deferred<JsonValue>();
  pending.reject(reason);
  return pending.promise;
}

let scheduler: ManualScheduler;
let loggerSpy: ReturnType<typeof createLoggerSpy>;
let runAbort: AbortController;

beforeEach(() => {
  scheduler = createManualScheduler();
  loggerSpy = createLoggerSpy();
  runAbort = new AbortController();
});

function run(
  implementation: ToolImplementation,
  overrides: Partial<RunToolWithLimitsArgs> = {},
): Promise<LimitedExecutionResult> {
  return runToolWithLimits({
    implementation,
    input: createSingleUse(VALIDATED),
    runId: "run_1",
    conversationId: "conv_1",
    logger: loggerSpy.logger,
    clock: createTickingClock(),
    timeoutMs: TIMEOUT_MS,
    signal: runAbort.signal,
    scheduler: scheduler.schedule,
    ...overrides,
  });
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("runToolWithLimits: outcomes", () => {
  it("returns the value the tool resolves to", async () => {
    const result = await run(implementationOf(() => Promise.resolve({ ok: true })));

    expect(result).toEqual({ kind: "value", value: { ok: true } });
  });

  it("passes the validated input to execute exactly once", async () => {
    const implementation = implementationOf(() => Promise.resolve("done"));

    await run(implementation);

    expect(implementation.spy).toHaveBeenCalledTimes(1);
    expect(implementation.spy.mock.calls[0]?.[0]).toBe(VALIDATED);
  });

  it("maps an asynchronous throw to the error class name only", async () => {
    class DatabaseUnavailable extends Error {}
    const implementation = implementationOf(() =>
      Promise.reject(new DatabaseUnavailable(`connect failed for ${SECRET}`)),
    );

    const result = await run(implementation);

    expect(result).toEqual({ kind: "threw", errorClass: "DatabaseUnavailable" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("maps a synchronous throw from execute to a threw result", async () => {
    const implementation: ToolImplementation = {
      parseInput: () => ({ ok: true, value: VALIDATED }),
      execute: () => {
        throw new TypeError(`bad ${SECRET}`);
      },
    };

    const result = await run(implementation);

    expect(result).toEqual({ kind: "threw", errorClass: "TypeError" });
  });

  it.each([
    ["a string", "boom"],
    ["null", null],
    ["a number", 42],
    ["undefined", undefined],
    ["a plain object", { message: SECRET }],
  ])("falls back to Error when the tool throws %s", async (_name, thrown) => {
    // A plain object has constructor Object: not an error class worth recording.
    const implementation = implementationOf(() => rejectWith(thrown));

    const result = await run(implementation);

    expect(result.kind).toBe("threw");
    const errorClass = result.kind === "threw" ? result.errorClass : "";
    expect(["Error", "Object"]).toContain(errorClass);
    expect(errorClass).not.toContain(SECRET);
  });

  it("falls back to Error when the class name is not a plain identifier", async () => {
    const hostile = new Error("x");
    Object.defineProperty(hostile, "constructor", { value: { name: `evil ${SECRET}` } });

    const result = await run(implementationOf(() => rejectWith(hostile)));

    expect(result).toEqual({ kind: "threw", errorClass: "Error" });
  });

  it("falls back to Error when reading the constructor throws", async () => {
    const hostile = {
      get constructor(): never {
        throw new Error(SECRET);
      },
    };

    const result = await run(implementationOf(() => rejectWith(hostile)));

    expect(result).toEqual({ kind: "threw", errorClass: "Error" });
  });

  it.each(["output_schema_mismatch", "output_not_json", "output_too_large"] as const)(
    "maps ToolOutputError(%s) to an output_error with that reason",
    async (reason) => {
      const result = await run(implementationOf(() => Promise.reject(new ToolOutputError(reason))));

      expect(result).toEqual({ kind: "output_error", reason });
    },
  );

  it("treats a ToolOutputError with an unknown reason as a plain throw", async () => {
    const forged = new ToolOutputError("output_not_json");
    Object.defineProperty(forged, "reason", { value: "something_else" });

    const result = await run(implementationOf(() => Promise.reject(forged)));

    expect(result).toEqual({ kind: "threw", errorClass: "ToolOutputError" });
  });

  it("maps an undefined result to output_not_json", async () => {
    const implementation = implementationOf(() =>
      Promise.resolve(undefined as unknown as JsonValue),
    );

    expect(await run(implementation)).toEqual({ kind: "output_error", reason: "output_not_json" });
  });

  it("keeps null, zero and empty string as real values", async () => {
    for (const value of [null, 0, "", false] as const) {
      const result = await run(implementationOf(() => Promise.resolve(value)));
      expect(result).toEqual({ kind: "value", value });
    }
  });
});

describe("runToolWithLimits: timeout", () => {
  it("returns timed_out without waiting for a tool that never settles, and aborts the tool", async () => {
    const hanging = deferred<JsonValue>();
    let toolSignal: AbortSignal | undefined;
    const implementation = implementationOf((_input, context) => {
      toolSignal = context.signal;
      return hanging.promise;
    });

    const pending = run(implementation);
    expect(scheduler.scheduledDelays).toEqual([TIMEOUT_MS]);
    expect(toolSignal?.aborted).toBe(false);
    scheduler.advance(TIMEOUT_MS);

    expect(await pending).toEqual({ kind: "timed_out" });
    expect(toolSignal?.aborted).toBe(true);
    expect(runAbort.signal.aborted).toBe(false);
  });

  it("abandons a tool that ignores its signal, and drops its late value with one warning", async () => {
    const stuck = deferred<JsonValue>();
    const before = countAbandonedExecutions();
    const implementation = implementationOf(() => stuck.promise);

    const pending = run(implementation, { logFields: { executionId: "exec_1", toolId: "t.slow" } });
    scheduler.advance(TIMEOUT_MS);
    const result = await pending;
    expect(result).toEqual({ kind: "timed_out" });
    expect(countAbandonedExecutions()).toBe(before + 1);

    stuck.resolve({ note: SECRET });
    await flush();

    expect(countAbandonedExecutions()).toBe(before);
    const warnings = loggerSpy.lines.filter((line) => line.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({
      lateOutcome: "value",
      runId: "run_1",
      executionId: "exec_1",
      toolId: "t.slow",
    });
    expect(JSON.stringify(loggerSpy.lines)).not.toContain(SECRET);
  });

  it("swallows a late rejection of an abandoned tool: no unhandled rejection, class name only", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const stuck = deferred<JsonValue>();
      const pending = run(implementationOf(() => stuck.promise));
      scheduler.advance(TIMEOUT_MS);
      expect(await pending).toEqual({ kind: "timed_out" });

      stuck.reject(new RangeError(`late ${SECRET}`));
      await flush();
      await flush();

      expect(unhandled).not.toHaveBeenCalled();
      const warning = loggerSpy.lines.find((line) => line.level === "warn");
      expect(warning?.fields).toMatchObject({ lateOutcome: "error", errorClass: "RangeError" });
      expect(JSON.stringify(loggerSpy.lines)).not.toContain(SECRET);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("settles once: a late result neither changes the result nor schedules anything", async () => {
    const stuck = deferred<JsonValue>();
    const pending = run(implementationOf(() => stuck.promise));
    scheduler.advance(TIMEOUT_MS);
    const first = await pending;

    stuck.resolve("late");
    await flush();

    expect(first).toEqual({ kind: "timed_out" });
    expect(scheduler.pendingCount()).toBe(0);
    expect(scheduler.scheduledDelays).toHaveLength(1);
  });

  it("does not let a failing logger turn a late result into an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const stuck = deferred<JsonValue>();
      const brokenLogger: ToolLogger = {
        debug: () => undefined,
        info: () => undefined,
        error: () => undefined,
        warn: () => {
          throw new Error("log sink down");
        },
      };
      const pending = run(
        implementationOf(() => stuck.promise),
        { logger: brokenLogger },
      );
      scheduler.advance(TIMEOUT_MS);
      await pending;

      stuck.resolve(1);
      await flush();

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("times out when the scheduler fires inside its own call, without running the tool", async () => {
    const implementation = implementationOf(() => Promise.resolve("never"));
    const cancel = vi.fn();

    const result = await run(implementation, {
      scheduler: (callback) => {
        callback();
        return cancel;
      },
    });

    expect(result).toEqual({ kind: "timed_out" });
    expect(implementation.spy).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("does not count a call that ended before the tool started as abandoned", async () => {
    const before = countAbandonedExecutions();

    await run(
      implementationOf(() => Promise.resolve(1)),
      {
        scheduler: (callback) => {
          callback();
          return () => undefined;
        },
      },
    );

    expect(countAbandonedExecutions()).toBe(before);
  });
});

describe("runToolWithLimits: cancellation", () => {
  it("returns cancelled when the run aborts mid-tool and aborts the tool signal", async () => {
    const hanging = deferred<JsonValue>();
    let toolSignal: AbortSignal | undefined;
    const pending = run(
      implementationOf((_input, context) => {
        toolSignal = context.signal;
        return hanging.promise;
      }),
    );

    runAbort.abort();

    expect(await pending).toEqual({ kind: "cancelled" });
    expect(toolSignal?.aborted).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("returns cancelled at once for a tool that ignores the signal, and drops its late result", async () => {
    const stuck = deferred<JsonValue>();
    const pending = run(implementationOf(() => stuck.promise));

    runAbort.abort();
    expect(await pending).toEqual({ kind: "cancelled" });
    stuck.resolve("late");
    await flush();

    expect(loggerSpy.lines.filter((line) => line.level === "warn")).toHaveLength(1);
  });

  it("does not call execute or schedule a timer when the signal is already aborted", async () => {
    runAbort.abort();
    const implementation = implementationOf(() => Promise.resolve("never"));
    const input = createSingleUse(VALIDATED);

    const result = await run(implementation, { input });

    expect(result).toEqual({ kind: "cancelled" });
    expect(implementation.spy).not.toHaveBeenCalled();
    expect(scheduler.scheduledDelays).toHaveLength(0);
    // The input was never taken, so the caller still holds it.
    expect(input.take()).toBe(VALIDATED);
  });

  it("ignores a run abort that comes after the tool settled", async () => {
    const result = await run(implementationOf(() => Promise.resolve("ok")));

    runAbort.abort();

    expect(result).toEqual({ kind: "value", value: "ok" });
  });

  it("settles once for: run abort, then a late timer, then the tool settling later", async () => {
    const before = countAbandonedExecutions();
    const stuck = deferred<JsonValue>();
    const implementation = implementationOf(() => stuck.promise);
    const results: LimitedExecutionResult[] = [];
    // A timer callback already queued when the cancel arrives still runs: cancel is best effort.
    let queuedTimer: (() => void) | undefined;
    const uncancellableScheduler = (callback: () => void): (() => void) => {
      queuedTimer = callback;
      return () => undefined;
    };
    const pending = run(implementation, { scheduler: uncancellableScheduler }).then((result) => {
      results.push(result);
      return result;
    });

    runAbort.abort();
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(countAbandonedExecutions()).toBe(before + 1);
    queuedTimer?.();
    expect(countAbandonedExecutions()).toBe(before + 1);
    stuck.resolve("late");
    await flush();

    expect(results).toEqual([{ kind: "cancelled" }]);
    expect(countAbandonedExecutions()).toBe(before);
    expect(loggerSpy.lines.filter((line) => line.level === "warn")).toHaveLength(1);
  });

  it("ignores a timer that fires after the run was cancelled", async () => {
    const hanging = deferred<JsonValue>();
    const pending = run(implementationOf(() => hanging.promise));

    runAbort.abort();
    const result = await pending;
    scheduler.fire();

    expect(result).toEqual({ kind: "cancelled" });
  });
});

describe("runToolWithLimits: cleanup", () => {
  it("cancels the timer when the tool succeeds", async () => {
    await run(implementationOf(() => Promise.resolve(1)));

    expect(scheduler.cancelCalls()).toBe(1);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("cancels the timer when the tool throws", async () => {
    await run(implementationOf(() => Promise.reject(new Error("x"))));

    expect(scheduler.cancelCalls()).toBe(1);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("removes the run abort listener on every way a call can end", async () => {
    const endings: Array<(impl: Deferred<JsonValue>) => void> = [
      (tool) => {
        tool.resolve(1);
      },
      (tool) => {
        tool.reject(new Error("x"));
      },
      () => {
        scheduler.fire();
      },
      () => {
        runAbort.abort();
      },
    ];

    for (const end of endings) {
      scheduler = createManualScheduler();
      runAbort = new AbortController();
      const added: unknown[] = [];
      const removed: unknown[] = [];
      const originalAdd = runAbort.signal.addEventListener.bind(runAbort.signal);
      const originalRemove = runAbort.signal.removeEventListener.bind(runAbort.signal);
      vi.spyOn(runAbort.signal, "addEventListener").mockImplementation(
        (type: string, listener: unknown, options?: unknown) => {
          if (type === "abort") added.push(listener);
          originalAdd(type, listener as EventListener, options as AddEventListenerOptions);
        },
      );
      vi.spyOn(runAbort.signal, "removeEventListener").mockImplementation(
        (type: string, listener: unknown) => {
          if (type === "abort") removed.push(listener);
          originalRemove(type, listener as EventListener);
        },
      );
      const tool = deferred<JsonValue>();

      const pending = run(implementationOf(() => tool.promise));
      expect(added).toHaveLength(1);
      end(tool);
      await pending;

      expect(removed).toEqual(added);
      expect(scheduler.pendingCount()).toBe(0);
    }
  });
});

describe("runToolWithLimits: tool context", () => {
  it("gives the tool a frozen context with the run ids and a bound logger", async () => {
    let seen: ToolContext | undefined;
    const implementation = implementationOf((_input, context) => {
      seen = context;
      context.logger.info({ runId: "run_spoofed", step: 1 }, "from the tool");
      return Promise.resolve(null);
    });

    await run(implementation, { logFields: { executionId: "exec_9", toolId: "t.echo" } });

    expect(seen?.runId).toBe("run_1");
    expect(seen?.conversationId).toBe("conv_1");
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.keys(seen ?? {}).sort()).toEqual(
      ["clock", "conversationId", "logger", "runId", "signal"].sort(),
    );
    expect(loggerSpy.lines[0]?.fields).toMatchObject({
      runId: "run_1",
      executionId: "exec_9",
      toolId: "t.echo",
      step: 1,
    });
  });

  it("hands the tool the injected clock, not the system clock", async () => {
    const clock = createTickingClock();
    const implementation = implementationOf((_input, context) => {
      context.clock.now();
      return Promise.resolve(null);
    });

    await run(implementation, { clock });

    expect(clock.reads()).toBe(1);
  });

  it("never reads the wall clock itself: a timeout needs only the scheduler", async () => {
    const dateNow = vi.spyOn(Date, "now");
    const hanging = deferred<JsonValue>();

    const pending = run(implementationOf(() => hanging.promise));
    scheduler.advance(TIMEOUT_MS);
    await pending;

    expect(dateNow).not.toHaveBeenCalled();
    dateNow.mockRestore();
  });

  it("takes the single-use input once, so a second run with the same holder fails", async () => {
    const input = createSingleUse(VALIDATED);
    await run(
      implementationOf(() => Promise.resolve(1)),
      { input },
    );

    const second = await run(
      implementationOf(() => Promise.resolve(2)),
      { input },
    );

    expect(second).toEqual({ kind: "threw", errorClass: "SingleUseAlreadyTakenError" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
