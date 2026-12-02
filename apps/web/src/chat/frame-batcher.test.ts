import { describe, expect, it, vi } from "vitest";
import { createFrameBatcher, defaultFrameScheduler, type FrameScheduler } from "./frame-batcher.js";

/** A scheduler the test fires by hand, like a browser frame. */
function createManualScheduler() {
  const queued = new Set<() => void>();
  const schedule: FrameScheduler = (callback) => {
    queued.add(callback);
    return () => queued.delete(callback);
  };
  return {
    schedule,
    get pendingFrames() {
      return queued.size;
    },
    runFrame() {
      const callbacks = [...queued];
      queued.clear();
      callbacks.forEach((callback) => {
        callback();
      });
    },
  };
}

describe("createFrameBatcher", () => {
  it("joins everything pushed within a frame into one flush", () => {
    const flush = vi.fn();
    const frames = createManualScheduler();
    const batcher = createFrameBatcher(flush, frames.schedule);

    batcher.push("a");
    batcher.push("b");
    batcher.push("c");
    expect(frames.pendingFrames).toBe(1);
    expect(flush).not.toHaveBeenCalled();

    frames.runFrame();
    expect(flush).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledWith("abc");
  });

  it("schedules a new frame for text pushed after a flush", () => {
    const flush = vi.fn();
    const frames = createManualScheduler();
    const batcher = createFrameBatcher(flush, frames.schedule);

    batcher.push("a");
    frames.runFrame();
    batcher.push("b");
    frames.runFrame();

    expect(flush.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("flushNow delivers pending text at once and drops the scheduled frame", () => {
    const flush = vi.fn();
    const frames = createManualScheduler();
    const batcher = createFrameBatcher(flush, frames.schedule);

    batcher.push("a");
    batcher.flushNow();
    expect(flush).toHaveBeenCalledWith("a");
    expect(frames.pendingFrames).toBe(0);

    frames.runFrame();
    expect(flush).toHaveBeenCalledOnce();
  });

  it("flushNow with nothing pending does nothing", () => {
    const flush = vi.fn();
    createFrameBatcher(flush, createManualScheduler().schedule).flushNow();
    expect(flush).not.toHaveBeenCalled();
  });

  it("ignores empty text", () => {
    const frames = createManualScheduler();
    const batcher = createFrameBatcher(vi.fn(), frames.schedule);
    batcher.push("");
    expect(frames.pendingFrames).toBe(0);
  });

  it("cancel drops pending text and the frame without flushing", () => {
    const flush = vi.fn();
    const frames = createManualScheduler();
    const batcher = createFrameBatcher(flush, frames.schedule);

    batcher.push("a");
    batcher.cancel();
    batcher.flushNow();
    frames.runFrame();

    expect(frames.pendingFrames).toBe(0);
    expect(flush).not.toHaveBeenCalled();
  });

  it("works again after a cancel", () => {
    const flush = vi.fn();
    const frames = createManualScheduler();
    const batcher = createFrameBatcher(flush, frames.schedule);

    batcher.push("a");
    batcher.cancel();
    batcher.push("b");
    frames.runFrame();

    expect(flush).toHaveBeenCalledExactlyOnceWith("b");
  });
});

describe("defaultFrameScheduler", () => {
  it("runs the callback on the next animation frame and can be cancelled", () => {
    vi.useFakeTimers();
    try {
      const callback = vi.fn();
      const cancelled = vi.fn();
      defaultFrameScheduler(callback);
      defaultFrameScheduler(cancelled)();

      vi.advanceTimersByTime(50);

      expect(callback).toHaveBeenCalledOnce();
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to a timer when requestAnimationFrame is missing", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", undefined);
    try {
      const callback = vi.fn();
      const cancel = defaultFrameScheduler(callback);
      vi.advanceTimersByTime(20);
      expect(callback).toHaveBeenCalledOnce();
      cancel();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
