import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { ApiProvider, useApiClient } from "./ApiProvider.js";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useApiClient", () => {
  it("returns the injected client", () => {
    const client = createFakeApiClient();
    const { result } = renderHook(() => useApiClient(), {
      wrapper: ({ children }) => <ApiProvider client={client}>{children}</ApiProvider>,
    });

    expect(result.current).toBe(client);
  });

  it("fails with a clear message outside the provider", () => {
    expect(() => renderHook(() => useApiClient())).toThrow(
      "useApiClient must be used inside <ApiProvider>",
    );
  });
});
