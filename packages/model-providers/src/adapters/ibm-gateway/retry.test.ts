import { describe, expect, it, vi } from "vitest";
import {
  AuthError,
  CancelledError,
  InvalidRequestError,
  MalformedResponseError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
} from "../../contracts/index.js";
import type { RetryPolicy } from "./config.js";
import { DEFAULT_RETRY_POLICY } from "./config.js";
import { abortableSleep, withRetry } from "./retry.js";

const POLICY: RetryPolicy = DEFAULT_RETRY_POLICY;
const FULL_WINDOW = 0.999999;

/** An operation that fails with the given errors in order, then succeeds. */
function failingThenOk(...errors: Error[]): () => Promise<string> {
  const queue = [...errors];
  return vi.fn(() => {
    const next = queue.shift();
    return next === undefined ? Promise.resolve("ok") : Promise.reject(next);
  });
}

function recordedSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
  };
}

describe("withRetry", () => {
  it("returns the first success without sleeping", async () => {
    const { sleep, delays } = recordedSleep();

    await expect(withRetry(failingThenOk(), POLICY, { sleep })).resolves.toBe("ok");
    expect(delays).toEqual([]);
  });

  it("retries an unavailable error and then succeeds", async () => {
    const operation = failingThenOk(new UnavailableError("down"));
    const { sleep } = recordedSleep();

    await expect(withRetry(operation, POLICY, { sleep, random: () => 0 })).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("gives up after maxRetries and throws the last error", async () => {
    const operation = failingThenOk(
      new UnavailableError("1"),
      new UnavailableError("2"),
      new UnavailableError("3"),
      new UnavailableError("4"),
    );
    const { sleep } = recordedSleep();

    await expect(withRetry(operation, POLICY, { sleep })).rejects.toThrow("3");
    expect(operation).toHaveBeenCalledTimes(POLICY.maxRetries + 1);
  });

  it("does not retry when maxRetries is 0", async () => {
    const operation = failingThenOk(new UnavailableError("down"));

    await expect(
      withRetry(operation, { ...POLICY, maxRetries: 0 }, { sleep: recordedSleep().sleep }),
    ).rejects.toBeInstanceOf(UnavailableError);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  const neverRetried: ReadonlyArray<readonly [string, Error]> = [
    ["auth", new AuthError("a")],
    ["invalid-request", new InvalidRequestError("i")],
    ["malformed-response", new MalformedResponseError("m")],
    ["cancelled", new CancelledError("c")],
    ["timeout (a full deadline repeated is bad UX)", new TimeoutError("t")],
    ["a plain Error", new Error("boom")],
  ];

  it.each(neverRetried)("does not retry %s", async (_name, error) => {
    const operation = failingThenOk(error);

    await expect(withRetry(operation, POLICY, { sleep: recordedSleep().sleep })).rejects.toBe(
      error,
    );
    expect(operation).toHaveBeenCalledTimes(1);
  });

  describe("delay", () => {
    it("uses exponential full jitter, doubling the window up to the cap", async () => {
      const { sleep, delays } = recordedSleep();
      const policy: RetryPolicy = { ...POLICY, maxRetries: 4, baseDelayMs: 100, maxDelayMs: 300 };
      const errors = [1, 2, 3, 4].map((n) => new UnavailableError(String(n)));

      await withRetry(failingThenOk(...errors), policy, { sleep, random: () => FULL_WINDOW });

      expect(delays.map(Math.round)).toEqual([100, 200, 300, 300]);
    });

    it("scales the window by the random value", async () => {
      const { sleep, delays } = recordedSleep();

      await withRetry(failingThenOk(new UnavailableError("x")), POLICY, {
        sleep,
        random: () => 0.5,
      });

      expect(delays).toEqual([POLICY.baseDelayMs * 0.5]);
    });

    it("waits at least the Retry-After hint", async () => {
      const { sleep, delays } = recordedSleep();
      const error = new RateLimitError("slow down", { retryAfterMs: 4000 });

      await withRetry(failingThenOk(error), POLICY, { sleep, random: () => 0 });

      expect(delays).toEqual([4000]);
    });

    it("prefers the jitter when it is longer than the hint", async () => {
      const { sleep, delays } = recordedSleep();
      const error = new RateLimitError("slow down", { retryAfterMs: 10 });

      await withRetry(failingThenOk(error), POLICY, { sleep, random: () => 0.5 });

      expect(delays).toEqual([250]);
    });

    it("does not retry when Retry-After exceeds maxRetryAfterMs, so the caller decides", async () => {
      const error = new RateLimitError("slow down", {
        retryAfterMs: POLICY.maxRetryAfterMs + 1,
      });
      const operation = failingThenOk(error);

      await expect(withRetry(operation, POLICY, { sleep: recordedSleep().sleep })).rejects.toBe(
        error,
      );
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it("retries a Retry-After exactly at the limit", async () => {
      const error = new RateLimitError("slow down", { retryAfterMs: POLICY.maxRetryAfterMs });
      const operation = failingThenOk(error);

      await withRetry(operation, POLICY, { sleep: recordedSleep().sleep });

      expect(operation).toHaveBeenCalledTimes(2);
    });
  });

  describe("cancellation", () => {
    it("stops with CancelledError when the signal aborts during the wait", async () => {
      const controller = new AbortController();
      const operation = failingThenOk(new UnavailableError("down"));

      const result = withRetry(operation, POLICY, { signal: controller.signal });
      await vi.waitFor(() => {
        expect(operation).toHaveBeenCalledTimes(1);
      });
      controller.abort();

      await expect(result).rejects.toBeInstanceOf(CancelledError);
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it("does not start a retry when already aborted", async () => {
      const controller = new AbortController();
      const operation = vi.fn(() => {
        controller.abort();
        return Promise.reject(new UnavailableError("down"));
      });
      const sleep = vi.fn(() => Promise.resolve());

      await expect(
        withRetry(operation, POLICY, { signal: controller.signal, sleep }),
      ).rejects.toBeInstanceOf(CancelledError);
      expect(sleep).not.toHaveBeenCalled();
    });
  });
});

describe("abortableSleep", () => {
  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    try {
      const done = vi.fn();
      const sleeping = abortableSleep(1000).then(done);

      await vi.advanceTimersByTimeAsync(999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await sleeping;
      expect(done).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects at once when the signal is already aborted", async () => {
    await expect(abortableSleep(1000, AbortSignal.abort())).rejects.toBeInstanceOf(CancelledError);
  });

  it("rejects when the signal aborts while waiting", async () => {
    const controller = new AbortController();
    const sleeping = abortableSleep(60_000, controller.signal);

    controller.abort();

    await expect(sleeping).rejects.toBeInstanceOf(CancelledError);
  });
});
