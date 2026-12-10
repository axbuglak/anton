import { describe, expect, it, vi } from "vitest";
import {
  MAX_BADGE_COUNT,
  MAX_NOTIFY_BODY_LENGTH,
  MAX_NOTIFY_TITLE_LENGTH,
  QUICK_INPUT_EVENT,
  clampBadge,
  noopDesktopBridge,
  resolveDesktopBridge,
  sanitizeNotificationText,
} from "./desktop-bridge.js";

function fakeHost(native?: unknown) {
  const target = new EventTarget();
  const host = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    ...(native === undefined ? {} : { __ANTON_DESKTOP__: native }),
  };
  return { host, fire: () => target.dispatchEvent(new Event(QUICK_INPUT_EVENT)) };
}

function fakeNative() {
  return {
    openOrFocus: vi.fn(() => Promise.resolve()),
    notify: vi.fn<(title: string, body: string) => Promise<void>>(() => Promise.resolve()),
    setBadge: vi.fn<(count: number) => Promise<void>>(() => Promise.resolve()),
  };
}

describe("desktop bridge detection", () => {
  it("returns the no-op bridge in a plain browser", async () => {
    const bridge = resolveDesktopBridge(fakeHost().host);
    expect(bridge).toBe(noopDesktopBridge);
    expect(bridge.isAvailable()).toBe(false);
    expect(await bridge.openOrFocus()).toBe(false);
    expect(await bridge.notify("a", "b")).toBe(false);
    expect(await bridge.setBadge(3)).toBe(false);
    const off = bridge.onQuickInput(() => undefined);
    expect(off).toBeTypeOf("function");
  });

  it.each([null, "yes", 1, {}, { openOrFocus: () => 1 }])(
    "ignores an incomplete injection %j",
    (injected) => {
      expect(resolveDesktopBridge(fakeHost(injected).host)).toBe(noopDesktopBridge);
    },
  );

  it("works when the host has no event methods", () => {
    const bridge = resolveDesktopBridge({ __ANTON_DESKTOP__: fakeNative() });
    expect(bridge.isAvailable()).toBe(true);
    expect(bridge.onQuickInput(() => undefined)).toBeTypeOf("function");
  });
});

describe("desktop bridge in the shell", () => {
  it("forwards openOrFocus and reports failure as false", async () => {
    const native = fakeNative();
    const bridge = resolveDesktopBridge(fakeHost(native).host);
    expect(await bridge.openOrFocus()).toBe(true);
    native.openOrFocus.mockRejectedValueOnce(new Error("boom"));
    expect(await bridge.openOrFocus()).toBe(false);
  });

  it("sanitizes and caps notification text", async () => {
    const native = fakeNative();
    const bridge = resolveDesktopBridge(fakeHost(native).host);
    const longBody = "x".repeat(MAX_NOTIFY_BODY_LENGTH + 50);
    await bridge.notify(`  Approval\u0000 needed\n‮ `, longBody);
    const [title, body] = native.notify.mock.calls[0] ?? [];
    expect(title).toBe("Approval needed");
    expect(body).toHaveLength(MAX_NOTIFY_BODY_LENGTH);
  });

  it("refuses an empty title", async () => {
    const native = fakeNative();
    const bridge = resolveDesktopBridge(fakeHost(native).host);
    expect(await bridge.notify(" \u0007 ", "body")).toBe(false);
    expect(native.notify).not.toHaveBeenCalled();
  });

  it("clamps the badge", async () => {
    const native = fakeNative();
    const bridge = resolveDesktopBridge(fakeHost(native).host);
    await bridge.setBadge(5000);
    await bridge.setBadge(-4);
    await bridge.setBadge(Number.NaN);
    await bridge.setBadge(2.9);
    expect(native.setBadge.mock.calls.map((call) => call[0])).toEqual([MAX_BADGE_COUNT, 0, 0, 2]);
  });

  it("delivers quick input events until unsubscribed", () => {
    const { host, fire } = fakeHost(fakeNative());
    const bridge = resolveDesktopBridge(host);
    const listener = vi.fn();
    const off = bridge.onQuickInput(listener);
    fire();
    off();
    fire();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("sanitizeNotificationText", () => {
  it("counts code points, not UTF-16 units", () => {
    const text = "😀".repeat(MAX_NOTIFY_TITLE_LENGTH + 5);
    expect(Array.from(sanitizeNotificationText(text, MAX_NOTIFY_TITLE_LENGTH))).toHaveLength(
      MAX_NOTIFY_TITLE_LENGTH,
    );
  });

  it("clampBadge floors", () => {
    expect(clampBadge(7.8)).toBe(7);
  });
});
