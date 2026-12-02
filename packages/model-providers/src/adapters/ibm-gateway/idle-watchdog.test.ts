import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAttemptGuard, TIMEOUT_ERROR_NAME } from "./idle-watchdog.js";

const TIMEOUT_MS = 1_000;
const TOTAL_MS = 60_000;
const LIMITS = { idleMs: TIMEOUT_MS, totalMs: TOTAL_MS };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createAttemptGuard", () => {
  it("aborts with a TimeoutError after timeoutMs without activity", () => {
    const guard = createAttemptGuard(undefined, LIMITS);

    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    expect(guard.signal.aborted).toBe(false);

    vi.advanceTimersByTime(1);
    expect(guard.signal.aborted).toBe(true);
    expect(guard.timedOut).toBe(true);
    expect(guard.callerAborted).toBe(false);
    expect(guard.signal.reason).toBeInstanceOf(DOMException);
    expect((guard.signal.reason as DOMException).name).toBe(TIMEOUT_ERROR_NAME);
  });

  it("postpones the timeout on reset", () => {
    const guard = createAttemptGuard(undefined, LIMITS);

    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    guard.reset();
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    expect(guard.signal.aborted).toBe(false);

    vi.advanceTimersByTime(1);
    expect(guard.timedOut).toBe(true);
  });

  it("aborts with the caller's reason when the caller cancels, and timedOut stays false", () => {
    const caller = new AbortController();
    const guard = createAttemptGuard(caller.signal, LIMITS);
    const reason = new Error("user cancelled");

    caller.abort(reason);

    expect(guard.signal.aborted).toBe(true);
    expect(guard.signal.reason).toBe(reason);
    expect(guard.callerAborted).toBe(true);
    expect(guard.timedOut).toBe(false);

    vi.advanceTimersByTime(TIMEOUT_MS * 2);
    expect(guard.timedOut).toBe(false);
    expect(guard.signal.reason).toBe(reason);
  });

  it("starts aborted when the caller signal is already aborted", () => {
    const caller = new AbortController();
    caller.abort(new Error("already"));

    const guard = createAttemptGuard(caller.signal, LIMITS);

    expect(guard.signal.aborted).toBe(true);
    expect(guard.callerAborted).toBe(true);
    expect(guard.timedOut).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer and removes the caller listener on dispose", () => {
    const caller = new AbortController();
    const removeListener = vi.spyOn(caller.signal, "removeEventListener");
    const guard = createAttemptGuard(caller.signal, LIMITS);

    guard.dispose();

    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));

    caller.abort();
    vi.advanceTimersByTime(TIMEOUT_MS * 2);
    expect(guard.signal.aborted).toBe(false);
    expect(guard.callerAborted).toBe(false);
    expect(guard.timedOut).toBe(false);
  });

  it("is idempotent on dispose", () => {
    const guard = createAttemptGuard(new AbortController().signal, LIMITS);

    guard.dispose();

    expect(() => {
      guard.dispose();
    }).not.toThrow();
  });

  it("ignores reset after dispose", () => {
    const guard = createAttemptGuard(undefined, LIMITS);
    guard.dispose();

    guard.reset();

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(TIMEOUT_MS * 2);
    expect(guard.signal.aborted).toBe(false);
  });

  it("ignores reset after the guard aborted", () => {
    const guard = createAttemptGuard(undefined, LIMITS);
    vi.advanceTimersByTime(TIMEOUT_MS);

    guard.reset();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses injected timers for the idle and the total limit", () => {
    const callbacks: Array<() => void> = [];
    const delays: number[] = [];
    const setTimer = vi.fn((callback: () => void, delayMs: number) => {
      callbacks.push(callback);
      delays.push(delayMs);
      return callbacks.length;
    });
    const clearTimer = vi.fn<(handle: unknown) => void>();
    const guard = createAttemptGuard(undefined, LIMITS, { setTimer, clearTimer });

    expect(delays).toEqual([TIMEOUT_MS, TOTAL_MS]);

    guard.reset();

    expect(clearTimer).toHaveBeenCalledWith(1);
    expect(delays).toEqual([TIMEOUT_MS, TOTAL_MS, TIMEOUT_MS]);

    callbacks[2]?.();
    expect(guard.timedOut).toBe(true);
  });
});

describe("createAttemptGuard: pause", () => {
  it("stops the idle timer without releasing the guard", () => {
    const guard = createAttemptGuard(undefined, LIMITS);

    guard.pause();
    vi.advanceTimersByTime(TIMEOUT_MS * 5);

    expect(guard.signal.aborted).toBe(false);
    expect(guard.timedOut).toBe(false);
  });

  it("is idempotent", () => {
    const guard = createAttemptGuard(undefined, LIMITS);

    guard.pause();
    expect(() => {
      guard.pause();
    }).not.toThrow();
    vi.advanceTimersByTime(TIMEOUT_MS * 2);

    expect(guard.signal.aborted).toBe(false);
  });

  it("restarts the idle timer on reset", () => {
    const guard = createAttemptGuard(undefined, LIMITS);
    guard.pause();
    vi.advanceTimersByTime(TIMEOUT_MS * 5);

    guard.reset();
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    expect(guard.signal.aborted).toBe(false);

    vi.advanceTimersByTime(1);
    expect(guard.timedOut).toBe(true);
  });

  it("still aborts on a caller abort while paused", () => {
    const caller = new AbortController();
    const guard = createAttemptGuard(caller.signal, LIMITS);
    guard.pause();

    caller.abort(new Error("user cancelled"));

    expect(guard.signal.aborted).toBe(true);
    expect(guard.callerAborted).toBe(true);
    expect(guard.timedOut).toBe(false);
  });

  it("does nothing after dispose", () => {
    const guard = createAttemptGuard(undefined, LIMITS);
    guard.dispose();

    expect(() => {
      guard.pause();
    }).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("createAttemptGuard: total limit", () => {
  const limits = { idleMs: TIMEOUT_MS, totalMs: 5 * TIMEOUT_MS };

  it("aborts with a TimeoutError at the total limit although activity keeps the idle timer alive", () => {
    const guard = createAttemptGuard(undefined, limits);

    for (let beat = 0; beat < 4; beat += 1) {
      vi.advanceTimersByTime(TIMEOUT_MS - 1);
      guard.reset();
    }
    expect(guard.signal.aborted).toBe(false);

    vi.advanceTimersByTime(TIMEOUT_MS);

    expect(guard.signal.aborted).toBe(true);
    expect(guard.timedOut).toBe(true);
    expect(guard.callerAborted).toBe(false);
    expect((guard.signal.reason as DOMException).name).toBe(TIMEOUT_ERROR_NAME);
  });

  it("is not stopped by pause, so a stalled consumer cannot hold the stream open forever", () => {
    const guard = createAttemptGuard(undefined, limits);
    guard.pause();

    vi.advanceTimersByTime(limits.totalMs);

    expect(guard.timedOut).toBe(true);
  });

  it("is not postponed by reset", () => {
    const guard = createAttemptGuard(undefined, limits);
    vi.advanceTimersByTime(limits.totalMs - 1);
    guard.reset();

    vi.advanceTimersByTime(1);

    expect(guard.timedOut).toBe(true);
  });

  it("clears both timers on dispose", () => {
    const guard = createAttemptGuard(undefined, limits);
    expect(vi.getTimerCount()).toBe(2);

    guard.dispose();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the total timer when the idle timer fires first", () => {
    createAttemptGuard(undefined, limits);

    vi.advanceTimersByTime(TIMEOUT_MS);

    expect(vi.getTimerCount()).toBe(0);
  });
});
