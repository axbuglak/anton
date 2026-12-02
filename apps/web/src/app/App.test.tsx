import { NetworkError } from "@anton/api-client";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../config/config-error.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { App } from "./App.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("App", () => {
  it("shows the shell with the empty state and probes through getHealth", async () => {
    const getHealth = vi.fn(() =>
      Promise.resolve({ status: "ok" as const, version: "t", uptimeSeconds: 0 }),
    );
    render(<App createClient={() => createFakeApiClient(getHealth)} />);

    expect(screen.getByRole("heading", { name: "Select or start a conversation" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Connecting…");

    await advance(0);

    expect(screen.getByRole("status").textContent).toBe("Connected");
    expect(getHealth).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) as unknown });
  });

  it("reports an unreachable backend and recovers", async () => {
    const getHealth = vi.fn<
      () => Promise<{ status: "ok"; version: string; uptimeSeconds: number }>
    >(() => Promise.reject(new NetworkError()));
    render(<App createClient={() => createFakeApiClient(getHealth)} />);

    await advance(2_000);
    expect(screen.getByRole("status").textContent).toBe("Backend unreachable");

    getHealth.mockResolvedValue({ status: "ok", version: "t", uptimeSeconds: 0 });
    await advance(2_000);
    expect(screen.getByRole("status").textContent).toBe("Connected");
  });

  it("shows the configuration message when the client cannot be created", () => {
    const failing = (): never => {
      throw new ConfigError("VITE_ANTON_API_BASE_URL must use http or https");
    };
    render(<App createClient={failing} />);

    expect(screen.getByRole("alert").textContent).toContain("misconfigured");
    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
  });
});
