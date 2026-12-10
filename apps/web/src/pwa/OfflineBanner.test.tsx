import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionStatus } from "../connection/connection-monitor.js";
import { bannerKind } from "./banner-state.js";
import { OfflineBanner } from "./OfflineBanner.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const connected: ConnectionStatus = { state: "connected" };

describe("bannerKind", () => {
  it.each<[boolean, ConnectionStatus, string | null]>([
    [true, { state: "connecting" }, null],
    [true, connected, null],
    [false, connected, "offline"],
    [true, { state: "disconnected", reason: "unreachable" }, "unreachable"],
    [true, { state: "disconnected", reason: "error" }, "reconnecting"],
    [true, { state: "disconnected", reason: "forbidden" }, null],
  ])("online=%s status=%j gives %s", (online, status, expected) => {
    expect(bannerKind({ online, status })).toBe(expected);
  });
});

describe("OfflineBanner", () => {
  it("is hidden while connected", () => {
    render(<OfflineBanner status={connected} />);
    expect(screen.getByTestId("offline-banner").hidden).toBe(true);
  });

  it("shows text, as plain text, when the server is unreachable", () => {
    render(<OfflineBanner status={{ state: "disconnected", reason: "unreachable" }} />);
    const banner = screen.getByTestId("offline-banner");
    expect(banner.textContent).toContain("Cannot reach your Anton server");
    expect(banner.hidden).toBe(false);
  });

  it("follows the browser online and offline events", () => {
    const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
    render(<OfflineBanner status={connected} />);
    expect(screen.getByTestId("offline-banner").hidden).toBe(true);

    online.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.getByTestId("offline-banner").textContent).toContain("You are offline");

    online.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(screen.getByTestId("offline-banner").hidden).toBe(true);
  });
});
