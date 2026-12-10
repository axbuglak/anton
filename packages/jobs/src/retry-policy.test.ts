import { describe, expect, it } from "vitest";
import {
  JobPermanentError,
  NO_BACKOFF,
  TransientError,
  classifyError,
  createBackoffPolicy,
  decideRetry,
  errorCodeOf,
  type RetryPolicy,
} from "./index.js";

const policy = (over: Partial<RetryPolicy> = {}): RetryPolicy => ({
  baseDelayMs: 1000,
  maxDelayMs: 10_000,
  factor: 2,
  jitter: 0,
  unknownRetries: 1,
  maxAttempts: 5,
  ...over,
});

describe("classification", () => {
  it("tells transient, permanent and unknown apart and never uses a message", () => {
    expect(classifyError(new TransientError("timeout"))).toBe("transient");
    expect(classifyError(new JobPermanentError("bad"))).toBe("permanent");
    expect(classifyError(new Error("secret"))).toBe("unknown");
    expect(classifyError("string")).toBe("unknown");
    expect(errorCodeOf(new TransientError("timeout"))).toBe("timeout");
    expect(errorCodeOf(new TransientError("Bad Code!"))).toBe("handler_error");
    expect(errorCodeOf(new Error("secret"))).toBe("handler_error");
  });
});

describe("decideRetry", () => {
  const transient = new TransientError("timeout");

  it("backs off exponentially from the first attempt", () => {
    const delays = [1, 2, 3, 4].map((n) => decideRetry(transient, n, policy()).delayMs);
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
  });

  it("caps the delay", () => {
    expect(decideRetry(transient, 4, policy({ maxDelayMs: 3000 }))).toEqual({
      retry: true,
      delayMs: 3000,
    });
    expect(decideRetry(transient, 4, policy({ maxDelayMs: 0 })).delayMs).toBe(0);
  });

  it("applies jitter by taking time off, never above the cap, with an injected random", () => {
    expect(decideRetry(transient, 2, policy({ jitter: 0.5, random: () => 0 })).delayMs).toBe(2000);
    expect(decideRetry(transient, 2, policy({ jitter: 0.5, random: () => 0.5 })).delayMs).toBe(
      1500,
    );
    expect(decideRetry(transient, 2, policy({ jitter: 1, random: () => 0.999 })).delayMs).toBe(2);
    // An out-of-range random is clamped, not trusted.
    expect(decideRetry(transient, 1, policy({ jitter: 0.5, random: () => 7 })).delayMs).toBe(500);
    expect(decideRetry(transient, 1, policy({ jitter: 0.5, random: () => -3 })).delayMs).toBe(1000);
  });

  it("stops at the attempt cap", () => {
    expect(decideRetry(transient, 4, policy({ maxAttempts: 5 })).retry).toBe(true);
    expect(decideRetry(transient, 5, policy({ maxAttempts: 5 }))).toEqual({
      retry: false,
      delayMs: 0,
    });
    expect(decideRetry(transient, 9, policy({ maxAttempts: 5 })).retry).toBe(false);
    expect(decideRetry(transient, 1, policy({ maxAttempts: 1 })).retry).toBe(false);
  });

  it("never retries a permanent error", () => {
    expect(decideRetry(new JobPermanentError("bad"), 1, policy())).toEqual({
      retry: false,
      delayMs: 0,
    });
  });

  it("retries an unknown error only up to unknownRetries attempts", () => {
    const unknown = new Error("x");
    expect(decideRetry(unknown, 1, policy()).retry).toBe(true);
    expect(decideRetry(unknown, 2, policy()).retry).toBe(false);
    expect(decideRetry(unknown, 2, policy({ unknownRetries: 3 })).retry).toBe(true);
    expect(decideRetry(unknown, 1, policy({ unknownRetries: 0 })).retry).toBe(false);
  });

  it("refuses a nonsense attempt number", () => {
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      expect(decideRetry(transient, attempt, policy()).retry).toBe(false);
    }
  });

  it("does not overflow with a huge attempt count", () => {
    const decision = decideRetry(transient, 19, policy({ maxAttempts: 20, factor: 10 }));
    expect(decision).toEqual({ retry: true, delayMs: 10_000 });
  });
});

describe("createBackoffPolicy", () => {
  it("validates", () => {
    expect(createBackoffPolicy({ baseDelayMs: 5 }).baseDelayMs).toBe(5);
    expect(() => createBackoffPolicy({ factor: 0.5 })).toThrow();
    expect(() => createBackoffPolicy({ jitter: 2 })).toThrow();
    expect(() => createBackoffPolicy({ baseDelayMs: -1 })).toThrow();
    expect(NO_BACKOFF.baseDelayMs).toBe(0);
  });
});
