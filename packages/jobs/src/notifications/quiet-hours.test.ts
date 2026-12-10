import { NotificationError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { isQuietAt, parseQuietHours } from "./quiet-hours.js";

describe("parseQuietHours", () => {
  it("parses a window and a zone", () => {
    expect(parseQuietHours("22:00-07:30", "Europe/Berlin")).toEqual({
      startMinute: 1320,
      endMinute: 450,
      timeZone: "Europe/Berlin",
    });
  });

  it.each(["", "22:00", "25:00-07:00", "22:00-07:60", "22:00-22:00", "7:00-8:00", "a-b"])(
    "refuses %j with the fixed error",
    (range) => {
      expect(() => parseQuietHours(range)).toThrow(NotificationError);
    },
  );

  it("refuses an unknown zone without quoting it", () => {
    try {
      parseQuietHours("22:00-07:00", "Mars/Olympus-SECRET");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(NotificationError);
      expect((error as Error).message).not.toContain("SECRET");
    }
  });
});

describe("isQuietAt", () => {
  const overnight = parseQuietHours("22:00-07:00");
  const daytime = parseQuietHours("13:00-14:00");

  it("is never quiet without a window", () => {
    expect(isQuietAt(new Date("2026-01-01T03:00:00Z"), undefined)).toBe(false);
  });

  it("handles a window that wraps past midnight, start inclusive and end exclusive", () => {
    expect(isQuietAt(new Date("2026-01-01T21:59:00Z"), overnight)).toBe(false);
    expect(isQuietAt(new Date("2026-01-01T22:00:00Z"), overnight)).toBe(true);
    expect(isQuietAt(new Date("2026-01-02T06:59:00Z"), overnight)).toBe(true);
    expect(isQuietAt(new Date("2026-01-02T07:00:00Z"), overnight)).toBe(false);
  });

  it("handles a same-day window", () => {
    expect(isQuietAt(new Date("2026-01-01T12:59:00Z"), daytime)).toBe(false);
    expect(isQuietAt(new Date("2026-01-01T13:30:00Z"), daytime)).toBe(true);
    expect(isQuietAt(new Date("2026-01-01T14:00:00Z"), daytime)).toBe(false);
  });

  it("reads the clock in the window's own zone", () => {
    const berlin = parseQuietHours("22:00-07:00", "Europe/Berlin");
    // 21:30 UTC in January is 22:30 in Berlin.
    expect(isQuietAt(new Date("2026-01-01T21:30:00Z"), berlin)).toBe(true);
    expect(isQuietAt(new Date("2026-01-01T12:00:00Z"), berlin)).toBe(false);
  });
});
