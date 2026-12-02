import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOAST_DURATION_MS, type ToastRequest } from "./toast-types.js";
import {
  MAX_QUEUED_ACTION_TOASTS,
  MAX_QUEUED_TOASTS,
  useToasts,
  type UseToastsOptions,
} from "./use-toasts.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function info(message: string, extra: Partial<ToastRequest> = {}): ToastRequest {
  return { kind: "info", message, ...extra };
}

function setup(options?: UseToastsOptions) {
  const hook = renderHook(() => useToasts(options));
  return {
    ...hook,
    show: (request: ToastRequest): number | null => {
      let id: number | null = null;
      act(() => {
        id = hook.result.current.controller.show(request);
      });
      return id;
    },
    call: (name: "dismiss" | "pause" | "resume") => {
      act(() => {
        hook.result.current[name]();
      });
    },
    advance: (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    },
    message: () => hook.result.current.current?.message ?? null,
  };
}

describe("useToasts", () => {
  it("has no current toast at first", () => {
    expect(setup().result.current.current).toBeNull();
  });

  it("shows a requested toast with defaults and increasing ids", () => {
    const t = setup();
    t.show(info("first"));
    expect(t.result.current.current).toMatchObject({
      id: 1,
      kind: "info",
      message: "first",
      durationMs: TOAST_DURATION_MS,
    });
    t.call("dismiss");
    t.show(info("second"));
    expect(t.result.current.current?.id).toBe(2);
  });

  it("keeps the action and custom duration of the request", () => {
    const t = setup();
    const run = vi.fn();
    t.show({ kind: "error", message: "m", action: { label: "Undo", run }, durationMs: 1000 });
    expect(t.result.current.current?.action?.label).toBe("Undo");
    expect(t.result.current.current?.durationMs).toBe(1000);
    expect(t.result.current.current?.kind).toBe("error");
  });

  it("shows one toast at a time, in order", () => {
    const t = setup();
    t.show(info("a"));
    t.show(info("b"));
    t.show(info("c"));
    expect(t.message()).toBe("a");
    t.advance(TOAST_DURATION_MS);
    expect(t.message()).toBe("b");
    t.advance(TOAST_DURATION_MS);
    expect(t.message()).toBe("c");
    t.advance(TOAST_DURATION_MS);
    expect(t.message()).toBeNull();
  });

  it("dismisses automatically only after the full duration", () => {
    const t = setup();
    t.show(info("a"));
    t.advance(TOAST_DURATION_MS - 1);
    expect(t.message()).toBe("a");
    t.advance(1);
    expect(t.message()).toBeNull();
  });

  it("uses a custom duration", () => {
    const t = setup();
    t.show(info("a", { durationMs: 1500 }));
    t.advance(1499);
    expect(t.message()).toBe("a");
    t.advance(1);
    expect(t.message()).toBeNull();
  });

  it("starts the timer of the next toast when it becomes visible, not when it was queued", () => {
    const t = setup();
    t.show(info("a", { durationMs: 1000 }));
    t.show(info("b", { durationMs: 2000 }));
    t.advance(1000);
    t.advance(1999);
    expect(t.message()).toBe("b");
    t.advance(1);
    expect(t.message()).toBeNull();
  });

  it("pause keeps the remaining time and resume continues with it", () => {
    const t = setup();
    t.show(info("a"));
    t.advance(4000);
    t.call("pause");
    t.advance(10_000);
    expect(t.message()).toBe("a");
    t.call("resume");
    t.advance(1999);
    expect(t.message()).toBe("a");
    t.advance(1);
    expect(t.message()).toBeNull();
  });

  it("pause and resume are idempotent and safe without a toast", () => {
    const t = setup();
    t.call("pause");
    t.call("resume");
    t.show(info("a"));
    t.call("resume");
    t.call("resume");
    expect(vi.getTimerCount()).toBe(1);
    t.advance(3000);
    t.call("pause");
    t.call("pause");
    t.advance(1000);
    t.call("resume");
    t.advance(2999);
    expect(t.message()).toBe("a");
    t.advance(1);
    expect(t.message()).toBeNull();
  });

  it("starts a fresh countdown for the next toast after a paused one is dismissed", () => {
    const t = setup();
    t.show(info("a"));
    t.show(info("b"));
    t.call("pause");
    t.call("dismiss");
    expect(t.message()).toBe("b");
    t.advance(TOAST_DURATION_MS);
    expect(t.message()).toBeNull();
  });

  it("dismiss removes the current toast, shows the next and cancels the old timer", () => {
    const t = setup();
    t.show(info("a"));
    t.show(info("b"));
    t.advance(1000);
    t.call("dismiss");
    expect(t.message()).toBe("b");
    expect(vi.getTimerCount()).toBe(1);
    t.advance(TOAST_DURATION_MS - 1);
    expect(t.message()).toBe("b");
  });

  it("dismiss without a toast does nothing", () => {
    const t = setup();
    t.call("dismiss");
    expect(t.result.current.current).toBeNull();
  });

  it("caps the queue and keeps the earliest toasts", () => {
    const t = setup();
    for (let index = 0; index < MAX_QUEUED_TOASTS + 3; index += 1)
      t.show(info(`m${String(index)}`));
    const seen: string[] = [];
    while (t.message() !== null) {
      seen.push(t.message() ?? "");
      t.call("dismiss");
    }
    expect(seen).toEqual(
      Array.from({ length: MAX_QUEUED_TOASTS }, (_, index) => `m${String(index)}`),
    );
  });

  describe("show result and the action toast rule", () => {
    const undo = (message: string): ToastRequest =>
      info(message, { action: { label: "Undo", run: vi.fn() } });

    function drain(t: ReturnType<typeof setup>): string[] {
      const seen: string[] = [];
      while (t.message() !== null) {
        seen.push(t.message() ?? "");
        t.call("dismiss");
      }
      return seen;
    }

    it("returns the id of the accepted toast, matching the visible one", () => {
      const t = setup();
      const first = t.show(info("a"));
      const second = t.show(info("b"));
      expect(first).toBe(t.result.current.current?.id);
      expect(second).toBe((first ?? 0) + 1);
    });

    it("returns null for a dropped toast and does not spend an id on it", () => {
      const t = setup();
      for (let index = 0; index < MAX_QUEUED_TOASTS; index += 1) t.show(info(`m${String(index)}`));
      expect(t.show(info("extra"))).toBeNull();
      t.call("dismiss");
      expect(t.show(info("late"))).toBe(MAX_QUEUED_TOASTS + 1);
    });

    it("never drops an Undo because plain toasts filled the queue", () => {
      const t = setup();
      for (let index = 0; index < MAX_QUEUED_TOASTS; index += 1) t.show(info(`m${String(index)}`));
      expect(t.show(undo("undo me"))).not.toBeNull();
      expect(drain(t)).toEqual([
        ...Array.from({ length: MAX_QUEUED_TOASTS }, (_, index) => `m${String(index)}`),
        "undo me",
      ]);
    });

    it("does not let Undo toasts take the room of plain ones", () => {
      const t = setup();
      for (let index = 0; index < 3; index += 1) t.show(undo(`u${String(index)}`));
      for (let index = 0; index < MAX_QUEUED_TOASTS; index += 1) {
        expect(t.show(info(`m${String(index)}`))).not.toBeNull();
      }
      expect(t.show(info("extra"))).toBeNull();
    });

    it("keeps first-come order across both kinds", () => {
      const t = setup();
      t.show(info("a"));
      t.show(undo("u"));
      t.show(info("b"));
      expect(drain(t)).toEqual(["a", "u", "b"]);
    });

    it("bounds the Undo toasts at a hard ceiling and then returns null", () => {
      const t = setup();
      const results = Array.from({ length: MAX_QUEUED_ACTION_TOASTS + 10 }, (_, index) =>
        t.show(undo(`u${String(index)}`)),
      );
      expect(results.filter((id) => id !== null)).toHaveLength(MAX_QUEUED_ACTION_TOASTS);
      expect(results.slice(MAX_QUEUED_ACTION_TOASTS).every((id) => id === null)).toBe(true);
      expect(drain(t)).toHaveLength(MAX_QUEUED_ACTION_TOASTS);
    });

    it("bounds the memory held: plain toasts and Undo toasts together", () => {
      const t = setup();
      for (let index = 0; index < 500; index += 1) {
        t.show(info(`m${String(index)}`));
        t.show(undo(`u${String(index)}`));
      }
      expect(drain(t)).toHaveLength(MAX_QUEUED_TOASTS + MAX_QUEUED_ACTION_TOASTS);
    });

    it("accepts an Undo again once the ceiling has room", () => {
      const t = setup();
      for (let index = 0; index < MAX_QUEUED_ACTION_TOASTS; index += 1) t.show(undo("u"));
      t.call("dismiss");
      expect(t.show(undo("late"))).not.toBeNull();
    });

    it("counts a toast that timed out as room", () => {
      const t = setup();
      for (let index = 0; index < MAX_QUEUED_TOASTS; index += 1) t.show(info("m"));
      t.advance(TOAST_DURATION_MS);
      expect(t.show(info("again"))).not.toBeNull();
    });

    it("gives several shows inside one act distinct ids and respects the cap", () => {
      const hook = renderHook(() => useToasts());
      let ids: Array<number | null> = [];
      act(() => {
        ids = Array.from({ length: MAX_QUEUED_TOASTS + 2 }, () =>
          hook.result.current.controller.show(info("x")),
        );
      });
      expect(ids.filter((id) => id !== null)).toEqual([1, 2, 3, 4, 5]);
    });

    it("passes restoreFocusTo to the visible toast", () => {
      const t = setup();
      const restoreFocusTo = () => null;
      t.show(info("a", { restoreFocusTo }));
      expect(t.result.current.current?.restoreFocusTo).toBe(restoreFocusTo);
    });
  });

  it("accepts new toasts again once the queue has room", () => {
    const t = setup();
    for (let index = 0; index < MAX_QUEUED_TOASTS; index += 1) t.show(info(`m${String(index)}`));
    t.call("dismiss");
    t.show(info("late"));
    expect(t.message()).toBe("m1");
    for (let index = 0; index < MAX_QUEUED_TOASTS - 1; index += 1) t.call("dismiss");
    expect(t.message()).toBe("late");
  });

  it("keeps the same controller and callbacks across renders", () => {
    const t = setup();
    const first = t.result.current;
    t.show(info("a"));
    t.rerender();
    expect(t.result.current.controller).toBe(first.controller);
    expect(t.result.current.controller.show).toBe(first.controller.show);
    expect(t.result.current.dismiss).toBe(first.dismiss);
    expect(t.result.current.pause).toBe(first.pause);
    expect(t.result.current.resume).toBe(first.resume);
  });

  it("uses injected timers and clock", () => {
    const callbacks: Array<() => void> = [];
    const setTimer = vi.fn((callback: () => void) => callbacks.push(callback));
    const clearTimer = vi.fn();
    const t = setup({ setTimer, clearTimer, now: () => 0 });
    t.show(info("a", { durationMs: 42 }));
    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 42);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      callbacks[0]?.();
    });
    expect(t.message()).toBeNull();
  });

  it("leaves no timer behind on unmount", () => {
    const t = setup();
    t.show(info("a"));
    t.show(info("b"));
    expect(vi.getTimerCount()).toBe(1);
    t.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind after a pause and an unmount", () => {
    const t = setup();
    t.show(info("a"));
    t.call("pause");
    t.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("works in StrictMode with one timer and one toast per request", () => {
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;
    const hook = renderHook(() => useToasts(), { wrapper });
    act(() => {
      hook.result.current.controller.show(info("a"));
      hook.result.current.controller.show(info("b"));
    });
    expect(hook.result.current.current?.message).toBe("a");
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS);
    });
    expect(hook.result.current.current?.message).toBe("b");
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS);
    });
    expect(hook.result.current.current).toBeNull();
    hook.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
