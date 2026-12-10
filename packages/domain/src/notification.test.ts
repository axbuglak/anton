import { describe, expect, it } from "vitest";
import {
  cleanNotificationLink,
  cleanNotificationText,
  safeNotificationLabel,
} from "./notification.js";

describe("notification text rules", () => {
  it("collapses whitespace, strips invisible characters and cuts by code points", () => {
    expect(cleanNotificationText("  a \n\t b\u200b c  ", 50)).toBe("a b c");
    const cut = cleanNotificationText("😀".repeat(30), 10);
    expect(Array.from(cut)).toHaveLength(10);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("keeps only in-app paths as links", () => {
    expect(cleanNotificationLink("/approvals")).toBe("/approvals");
    expect(cleanNotificationLink("/c/conv_01ABC")).toBe("/c/conv_01ABC");
    for (const bad of [
      "https://x.test",
      "//x.test",
      "javascript:alert(1)",
      "/a?b=1",
      "/../x",
      "x",
    ]) {
      expect(cleanNotificationLink(bad)).toBeNull();
    }
    expect(cleanNotificationLink(null)).toBeNull();
    expect(cleanNotificationLink(`/${"a".repeat(300)}`)).toBeNull();
  });

  it("keeps only label-shaped values", () => {
    expect(safeNotificationLabel("obsidian.create")).toBe("obsidian.create");
    expect(safeNotificationLabel("two words")).toBe("unknown");
    expect(safeNotificationLabel("")).toBe("unknown");
  });
});
