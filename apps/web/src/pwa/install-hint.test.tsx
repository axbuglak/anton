import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installHint } from "./install-hint.js";
import { InstallHint } from "./InstallHint.js";
import { registerServiceWorker } from "./register-service-worker.js";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) CriOS/130.0 Mobile/15E148";
const base = { standalone: false, dismissed: false, canPrompt: false };

describe("installHint", () => {
  it("hints Share on iOS Safari only", () => {
    expect(installHint({ ...base, userAgent: IPHONE_SAFARI })).toBe("ios-share");
    expect(installHint({ ...base, userAgent: IPHONE_CHROME })).toBeNull();
    expect(installHint({ ...base, userAgent: "Mozilla/5.0 (Macintosh)" })).toBeNull();
  });

  it("is silent once installed or dismissed", () => {
    expect(installHint({ ...base, userAgent: IPHONE_SAFARI, standalone: true })).toBeNull();
    expect(installHint({ ...base, userAgent: IPHONE_SAFARI, dismissed: true })).toBeNull();
  });

  it("offers the install prompt when the browser provided one", () => {
    expect(installHint({ ...base, userAgent: "x", canPrompt: true })).toBe("prompt");
  });
});

describe("InstallHint", () => {
  it("shows nothing in a plain desktop browser", () => {
    const { container } = render(<InstallHint />);
    expect(container.textContent).toBe("");
  });

  it("shows the prompt button after beforeinstallprompt and remembers a dismissal", () => {
    const { container } = render(<InstallHint />);
    const event = new Event("beforeinstallprompt", { cancelable: true });
    fireEvent(window, event);
    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByRole("button", { name: "Install" })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(container.textContent).toBe("");
    expect(window.localStorage.getItem("anton.installHint.dismissed")).toBe("1");
  });
});

describe("registerServiceWorker", () => {
  it("does nothing in development, without a secure context or without support", async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    expect(
      await registerServiceWorker(false, { isSecureContext: true, serviceWorker: { register } }),
    ).toBe(false);
    expect(
      await registerServiceWorker(true, { isSecureContext: false, serviceWorker: { register } }),
    ).toBe(false);
    expect(await registerServiceWorker(true, { isSecureContext: true })).toBe(false);
    expect(register).not.toHaveBeenCalled();
  });

  it("registers the worker at root scope in production", async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    expect(
      await registerServiceWorker(true, { isSecureContext: true, serviceWorker: { register } }),
    ).toBe(true);
    expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/" });
  });

  it("logs only the error name when registration fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const register = vi.fn().mockRejectedValue(new TypeError("secret detail"));
    expect(
      await registerServiceWorker(true, { isSecureContext: true, serviceWorker: { register } }),
    ).toBe(false);
    expect(spy).toHaveBeenCalledWith("Anton service worker:", "TypeError");
  });
});
