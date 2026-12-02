import { ApiError, NetworkError, UnexpectedResponseError } from "@anton/api-client";
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  CONNECTED_INTERVAL_MS,
  FAILURE_THRESHOLD,
  PROBE_TIMEOUT_MS,
  RETRY_INTERVAL_MS,
  type DisconnectReason,
} from "./connection-monitor.js";
import { useConnectionStatus } from "./use-connection-status.js";

type Probe = (signal: AbortSignal) => Promise<void>;

const apiError = (status: number): ApiError =>
  new ApiError({ code: "forbidden", status, requestId: "req_1" });

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
}

/** A probe that rejects as a real fetch does when its signal is aborted. */
function probeHonouringSignal(onStart?: () => void, onSettle?: () => void): Probe {
  return (signal) => {
    onStart?.();
    return new Promise<void>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          onSettle?.();
          reject(new DOMException("aborted", "AbortError"));
        },
        { once: true },
      );
    });
  };
}

let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility("visible");
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useConnectionStatus", () => {
  it("starts connecting and becomes connected after one success", async () => {
    const probe = vi.fn<Probe>(() => Promise.resolve());
    const { result } = renderHook(() => useConnectionStatus({ probe }));

    expect(result.current).toEqual({ state: "connecting" });
    await advance(0);

    expect(result.current).toEqual({ state: "connected" });
  });

  it("disconnects only after the failure threshold, then recovers on success", async () => {
    const probe = vi.fn<Probe>(() => Promise.reject(new NetworkError()));
    const { result } = renderHook(() => useConnectionStatus({ probe }));

    await advance(0);
    expect(FAILURE_THRESHOLD).toBe(2);
    expect(result.current.state).toBe("connecting");
    await advance(RETRY_INTERVAL_MS);
    expect(result.current).toEqual({ state: "disconnected", reason: "unreachable" });

    probe.mockResolvedValue(undefined);
    await advance(RETRY_INTERVAL_MS);
    expect(result.current).toEqual({ state: "connected" });
  });

  it("does not disconnect on a single failure after being connected", async () => {
    const probe = vi.fn<Probe>(() => Promise.resolve());
    const { result } = renderHook(() => useConnectionStatus({ probe }));
    await advance(0);

    probe.mockRejectedValueOnce(new NetworkError());
    await advance(CONNECTED_INTERVAL_MS);
    expect(result.current.state).toBe("connected");

    await advance(RETRY_INTERVAL_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(result.current.state).toBe("connected");
  });

  it("honours a custom failure threshold", async () => {
    const probe = vi.fn<Probe>(() => Promise.reject(new NetworkError()));
    const { result } = renderHook(() => useConnectionStatus({ probe, failureThreshold: 1 }));

    await advance(0);

    expect(result.current.state).toBe("disconnected");
  });

  it.each<[string, Error, DisconnectReason]>([
    ["403 is forbidden", apiError(403), "forbidden"],
    ["a network failure is unreachable", new NetworkError(), "unreachable"],
    [
      "a non-envelope response is unreachable",
      new UnexpectedResponseError(502, "no_error_envelope"),
      "unreachable",
    ],
    [
      "an invalid body is an error, not an outage",
      new UnexpectedResponseError(200, "invalid_body"),
      "error",
    ],
    ["a 5xx envelope is unreachable", apiError(503), "unreachable"],
    ["another 4xx is an error", apiError(400), "error"],
    ["an unknown failure is an error", new TypeError("boom"), "error"],
  ])("maps %s", async (_name, failure, reason) => {
    const probe = vi.fn<Probe>(() => Promise.reject(failure));
    const { result } = renderHook(() => useConnectionStatus({ probe, failureThreshold: 1 }));

    await advance(0);

    expect(result.current).toEqual({ state: "disconnected", reason });
  });

  it("probes every connected interval while connected and every retry interval otherwise", async () => {
    const probe = vi.fn<Probe>(() => Promise.resolve());
    renderHook(() => useConnectionStatus({ probe }));
    await advance(0);
    expect(probe).toHaveBeenCalledTimes(1);

    await advance(CONNECTED_INTERVAL_MS - 1);
    expect(probe).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(probe).toHaveBeenCalledTimes(2);

    probe.mockRejectedValue(new NetworkError());
    await advance(CONNECTED_INTERVAL_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    await advance(RETRY_INTERVAL_MS - 1);
    expect(probe).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it("aborts a probe that honours its signal at the deadline and starts the next one only after the retry delay", async () => {
    let running = 0;
    let maxRunning = 0;
    const probe = vi.fn<Probe>(
      probeHonouringSignal(
        () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
        },
        () => {
          running -= 1;
        },
      ),
    );
    const { result } = renderHook(() => useConnectionStatus({ probe, failureThreshold: 1 }));

    await advance(PROBE_TIMEOUT_MS - 1);
    expect(result.current.state).toBe("connecting");
    await advance(1);
    expect(result.current).toEqual({ state: "disconnected", reason: "unreachable" });
    expect(running).toBe(0);

    await advance(RETRY_INTERVAL_MS - 1);
    expect(probe).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
  });

  it("does not wait for a probe that ignores its signal: it times out, keeps probing and ignores the late result", async () => {
    const settleLate: (() => void)[] = [];
    const probe = vi.fn<Probe>(
      () =>
        new Promise<void>((resolve) => {
          settleLate.push(resolve);
        }),
    );
    const { result } = renderHook(() => useConnectionStatus({ probe, failureThreshold: 1 }));

    await advance(PROBE_TIMEOUT_MS);
    expect(result.current).toEqual({ state: "disconnected", reason: "unreachable" });

    // By design the loop moves on, so a probe that ignores its signal is still running here.
    await advance(RETRY_INTERVAL_MS);
    expect(probe).toHaveBeenCalledTimes(2);

    // The first probe finally succeeds. Its outcome belongs to a probe that already timed out.
    settleLate[0]?.();
    await advance(0);
    expect(result.current).toEqual({ state: "disconnected", reason: "unreachable" });
  });

  it("aborts the signal handed to a slow probe when the timeout fires", async () => {
    let received: AbortSignal | undefined;
    const probe = vi.fn<Probe>((signal) => {
      received = signal;
      return new Promise<void>(() => undefined);
    });
    renderHook(() => useConnectionStatus({ probe }));

    await advance(PROBE_TIMEOUT_MS - 1);
    expect(received?.aborted).toBe(false);
    await advance(1);

    expect(received?.aborted).toBe(true);
  });

  it("probes at once when the page becomes visible, but not while a probe is in flight", async () => {
    let release: () => void = () => undefined;
    const probe = vi.fn<Probe>(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderHook(() => useConnectionStatus({ probe }));
    expect(probe).toHaveBeenCalledTimes(1);

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(probe).toHaveBeenCalledTimes(1);

    release();
    await advance(0);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("does not probe when the page becomes hidden", async () => {
    const probe = vi.fn<Probe>(() => Promise.resolve());
    renderHook(() => useConnectionStatus({ probe }));
    await advance(0);
    expect(probe).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await advance(0);

    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("probes at once on the online event, once per in-flight probe", async () => {
    let release: () => void = () => undefined;
    const probe = vi.fn<Probe>(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderHook(() => useConnectionStatus({ probe }));
    expect(probe).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
    });
    expect(probe).toHaveBeenCalledTimes(1);

    release();
    await advance(0);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("aborts the in-flight probe and leaves no timers or listeners on unmount", () => {
    let received: AbortSignal | undefined;
    const probe = vi.fn<Probe>((signal) => {
      received = signal;
      return new Promise<void>(() => undefined);
    });
    const removeDocument = vi.spyOn(document, "removeEventListener");
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderHook(() => useConnectionStatus({ probe }));

    unmount();

    expect(received?.aborted).toBe(true);
    expect(removeDocument).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(removeWindow).toHaveBeenCalledWith("online", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not probe again or warn when a result arrives after unmount", async () => {
    let resolveProbe: () => void = () => undefined;
    const probe = vi.fn<Probe>(
      () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const { unmount } = renderHook(() => useConnectionStatus({ probe }));
    unmount();

    resolveProbe();
    await advance(CONNECTED_INTERVAL_MS * 2);

    expect(probe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // React reports a state update that is not wrapped in act(), so silence means none happened.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("survives a StrictMode double effect with a single live probe loop", async () => {
    const probe = vi.fn<Probe>(() => Promise.resolve());
    const { result } = renderHook(() => useConnectionStatus({ probe }), { wrapper: StrictMode });

    await advance(0);
    expect(result.current.state).toBe("connected");
    const callsAfterStart = probe.mock.calls.length;

    await advance(CONNECTED_INTERVAL_MS);
    expect(probe.mock.calls.length - callsAfterStart).toBe(1);
  });
});
