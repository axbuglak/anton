import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NARROW_QUERY, useIsNarrow } from "./use-is-narrow.js";

type Listener = () => void;

/** A controllable stand-in for the object returned by window.matchMedia. */
function createFakeMediaQuery(matches: boolean) {
  const listeners = new Set<Listener>();
  const query = {
    matches,
    addEventListener: vi.fn((_type: string, listener: Listener) => listeners.add(listener)),
    removeEventListener: vi.fn((_type: string, listener: Listener) => listeners.delete(listener)),
  };
  return {
    query: query as unknown as MediaQueryList,
    listenerCount: () => listeners.size,
    change(next: boolean) {
      query.matches = next;
      listeners.forEach((listener) => {
        listener();
      });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useIsNarrow", () => {
  it("asks for the same breakpoint the stylesheet uses", () => {
    const fake = createFakeMediaQuery(false);
    const matchMedia = vi.fn(() => fake.query);

    renderHook(() => {
      useIsNarrow(matchMedia);
    });

    expect(matchMedia).toHaveBeenCalledWith(NARROW_QUERY);
    expect(NARROW_QUERY).toBe("(max-width: 719.98px)");
  });

  it("reports the initial match and follows changes", () => {
    const fake = createFakeMediaQuery(true);
    const matchMedia = () => fake.query;
    const { result } = renderHook(() => useIsNarrow(matchMedia));
    expect(result.current).toBe(true);

    act(() => {
      fake.change(false);
    });
    expect(result.current).toBe(false);

    act(() => {
      fake.change(true);
    });
    expect(result.current).toBe(true);
  });

  it("removes its listener on unmount", () => {
    const fake = createFakeMediaQuery(false);
    const matchMedia = () => fake.query;
    const { unmount } = renderHook(() => useIsNarrow(matchMedia));
    expect(fake.listenerCount()).toBe(1);

    unmount();

    expect(fake.listenerCount()).toBe(0);
  });

  it("is false when matchMedia is missing, as in jsdom", () => {
    expect(globalThis.matchMedia).toBeUndefined();

    const { result } = renderHook(() => useIsNarrow());

    expect(result.current).toBe(false);
  });

  it("uses window.matchMedia by default when it exists", () => {
    const fake = createFakeMediaQuery(true);
    vi.stubGlobal("matchMedia", () => fake.query);

    const { result } = renderHook(() => useIsNarrow());

    expect(result.current).toBe(true);
  });
});
