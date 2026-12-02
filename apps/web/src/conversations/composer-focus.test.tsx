import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerFocusProvider, useFocusComposer, useFocusRequest } from "./composer-focus.js";

afterEach(cleanup);

function wrapper({ children }: { readonly children: ReactNode }) {
  return <ComposerFocusProvider>{children}</ComposerFocusProvider>;
}

describe("composer focus", () => {
  it("raises a request that the consumer clears when it was handled", () => {
    const { result } = renderHook(
      () => ({ focus: useFocusComposer(), request: useFocusRequest() }),
      { wrapper },
    );
    expect(result.current.request?.requested).toBe(false);

    act(() => {
      result.current.focus();
    });
    expect(result.current.request?.requested).toBe(true);

    act(() => {
      result.current.request?.markHandled();
    });
    expect(result.current.request?.requested).toBe(false);
  });

  it("can be requested again after it was handled", () => {
    const { result } = renderHook(
      () => ({ focus: useFocusComposer(), request: useFocusRequest() }),
      { wrapper },
    );

    act(() => {
      result.current.focus();
    });
    act(() => {
      result.current.request?.markHandled();
    });
    act(() => {
      result.current.focus();
    });

    expect(result.current.request?.requested).toBe(true);
  });

  it("has no request without a provider, so a chat can render alone", () => {
    const { result } = renderHook(() => useFocusRequest());

    expect(result.current).toBeNull();
  });

  it("refuses to give a trigger without a provider", () => {
    const Probe = () => {
      useFocusComposer();
      return null;
    };
    const quiet = () => undefined;
    const original = console.error;
    console.error = quiet;
    try {
      expect(() => render(<Probe />)).toThrow("ComposerFocusProvider");
    } finally {
      console.error = original;
    }
  });
});
