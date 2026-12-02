import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionIndicator } from "./ConnectionIndicator.js";
import type { ConnectionStatus } from "./connection-monitor.js";

afterEach(cleanup);

describe("ConnectionIndicator", () => {
  it.each<[ConnectionStatus, string]>([
    [{ state: "connecting" }, "Connecting…"],
    [{ state: "connected" }, "Connected"],
    [{ state: "disconnected", reason: "unreachable" }, "Backend unreachable"],
    [
      { state: "disconnected", reason: "forbidden" },
      "Access refused. Open the app through http://localhost or http://127.0.0.1.",
    ],
    [{ state: "disconnected", reason: "error" }, "Connection error"],
  ])("shows text for %j", (status, text) => {
    render(<ConnectionIndicator status={status} />);

    const region = screen.getByRole("status");
    expect(region.textContent).toBe(text);
    expect(region.getAttribute("aria-live")).toBe("polite");
  });

  it("names no dev server port, which does not exist in a production build", () => {
    render(<ConnectionIndicator status={{ state: "disconnected", reason: "forbidden" }} />);

    expect(screen.getByRole("status").textContent).not.toMatch(/:\d+/);
  });

  it("hides the decorative dot from assistive technology", () => {
    render(<ConnectionIndicator status={{ state: "connected" }} />);

    const dot = screen.getByRole("status").querySelector(".connection__dot");
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
  });
});
