import { afterEach, describe, expect, it, vi } from "vitest";
import { createRealScheduler } from "./real-scheduler.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createRealScheduler", () => {
  it("fires the callback once after the delay", () => {
    vi.useFakeTimers();
    const callback = vi.fn();

    createRealScheduler()(callback, 500);
    vi.advanceTimersByTime(499);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(10_000);

    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("does not fire after the returned cancel function ran", () => {
    vi.useFakeTimers();
    const callback = vi.fn();

    const cancel = createRealScheduler()(callback, 500);
    cancel();
    vi.advanceTimersByTime(10_000);

    expect(callback).not.toHaveBeenCalled();
  });

  it("unrefs the timer so it never keeps the process alive", () => {
    const unref = vi.fn();
    const timer = { unref } as unknown as ReturnType<typeof setTimeout>;
    vi.spyOn(globalThis, "setTimeout").mockReturnValue(timer);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => undefined);

    const cancel = createRealScheduler()(() => undefined, 100);
    cancel();

    expect(unref).toHaveBeenCalledTimes(1);
    expect(globalThis.clearTimeout).toHaveBeenCalledWith(timer);
  });
});
