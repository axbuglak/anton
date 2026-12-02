import { afterEach, describe, expect, it, vi } from "vitest";
import { createIntervalScheduler } from "./interval-scheduler.js";

describe("createIntervalScheduler", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ticks every interval until cancelled", () => {
    vi.useFakeTimers();
    const tick = vi.fn();

    const cancel = createIntervalScheduler()(tick, 100);
    vi.advanceTimersByTime(350);
    cancel();
    vi.advanceTimersByTime(500);

    expect(tick).toHaveBeenCalledTimes(3);
  });
});
