import { describe, expect, it } from "vitest";
import { clampBadge, sanitizeNotificationText } from "./desktop-bridge.js";

// Mirrors the #[cfg(test)] cases in apps/desktop/src-tauri/src/guard.rs (not runnable here).
// apps/desktop/src/guard-limits.test.ts checks the Rust constants equal the JS ones.
describe("JS bridge agrees with the Rust guard cases", () => {
  it("sanitises like guard.rs", () => {
    expect(sanitizeNotificationText("  Approval\u0000\u202E needed\n ", 80)).toBe(
      "Approval needed",
    );
    expect(Array.from(sanitizeNotificationText("\u{1F600}".repeat(90), 80))).toHaveLength(80);
    expect(sanitizeNotificationText(" \u0007 ", 80)).toBe("");
  });

  it("clamps the badge like guard.rs", () => {
    expect([5000, -4, Number.NaN, 2.9].map(clampBadge)).toEqual([999, 0, 0, 2]);
  });
});
