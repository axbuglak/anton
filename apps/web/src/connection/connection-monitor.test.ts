import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTED_INTERVAL_MS,
  startConnectionMonitor,
  type ConnectionStatus,
} from "./connection-monitor.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("startConnectionMonitor", () => {
  it("reports a result once and nothing after stop", async () => {
    let resolveProbe: () => void = () => undefined;
    const probe = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const onChange = vi.fn<(status: ConnectionStatus) => void>();
    const stop = startConnectionMonitor({ probe }, onChange);

    stop();
    resolveProbe();
    await vi.advanceTimersByTimeAsync(CONNECTED_INTERVAL_MS * 2);

    expect(onChange).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("reports connected for a healthy probe, which is the contrast case for the test above", async () => {
    const onChange = vi.fn<(status: ConnectionStatus) => void>();
    const stop = startConnectionMonitor({ probe: () => Promise.resolve() }, onChange);

    await vi.advanceTimersByTimeAsync(0);

    expect(onChange).toHaveBeenCalledExactlyOnceWith({ state: "connected" });
    stop();
  });

  it("reports nothing when a probe is aborted by stop, even if it rejects", async () => {
    const probe = (signal: AbortSignal): Promise<void> =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    const onChange = vi.fn<(status: ConnectionStatus) => void>();
    const stop = startConnectionMonitor({ probe, failureThreshold: 1 }, onChange);

    stop();
    await vi.advanceTimersByTimeAsync(CONNECTED_INTERVAL_MS * 2);

    expect(onChange).not.toHaveBeenCalled();
  });
});
