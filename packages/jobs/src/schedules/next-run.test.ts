import { describe, expect, it } from "vitest";
import {
  assertCronNotTooFrequent,
  dueSlots,
  nextCronSlot,
  parseIntervalMinutes,
} from "./next-run.js";

const BERLIN = "Europe/Berlin";
const at = (iso: string): Date => new Date(iso);
const iso = (d: Date | undefined): string | undefined => d?.toISOString();

describe("cron next run across DST (Europe/Berlin)", () => {
  it("spring forward: a slot inside the skipped hour still fires once that day", () => {
    // 2026-03-29 02:00 -> 03:00. 02:30 does not exist; the library moves it to the next valid time.
    const slots: string[] = [];
    let cursor = at("2026-03-28T12:00:00Z");
    for (let i = 0; i < 3; i += 1) {
      const next = nextCronSlot("30 2 * * *", BERLIN, cursor);
      slots.push(iso(next) ?? "none");
      cursor = next ?? cursor;
    }
    expect(slots).toEqual([
      "2026-03-29T01:30:00.000Z",
      "2026-03-30T00:30:00.000Z",
      "2026-03-31T00:30:00.000Z",
    ]);
    // Exactly one slot on the gap day.
    expect(slots.filter((s) => s.startsWith("2026-03-29"))).toHaveLength(1);
  });

  it("fall back: a slot in the repeated hour fires once, not twice", () => {
    // 2026-10-25 03:00 -> 02:00, so 02:30 happens twice.
    const slots: string[] = [];
    let cursor = at("2026-10-24T12:00:00Z");
    for (let i = 0; i < 3; i += 1) {
      const next = nextCronSlot("30 2 * * *", BERLIN, cursor);
      slots.push(iso(next) ?? "none");
      cursor = next ?? cursor;
    }
    expect(slots.filter((s) => s.startsWith("2026-10-25"))).toHaveLength(1);
    expect(slots[1]).toBe("2026-10-26T01:30:00.000Z");
  });

  it("an hourly schedule is not doubled by the overlap hour", () => {
    const slots: string[] = [];
    let cursor = at("2026-10-24T23:00:00Z");
    for (let i = 0; i < 4; i += 1) {
      const next = nextCronSlot("0 * * * *", BERLIN, cursor);
      slots.push(iso(next) ?? "none");
      cursor = next ?? cursor;
    }
    // Strictly increasing, one hour apart, in absolute time.
    const gaps = slots.slice(1).map((s, i) => at(s).getTime() - at(slots[i] ?? s).getTime());
    expect(gaps.every((gap) => gap === 3_600_000)).toBe(true);
  });

  it("the same wall time keeps its local hour across the change", () => {
    expect(iso(nextCronSlot("0 9 * * *", BERLIN, at("2026-03-28T12:00:00Z")))).toBe(
      "2026-03-29T07:00:00.000Z",
    );
    expect(iso(nextCronSlot("0 9 * * *", BERLIN, at("2026-03-27T12:00:00Z")))).toBe(
      "2026-03-28T08:00:00.000Z",
    );
  });
});

describe("validation", () => {
  it("refuses six fields, aliases, garbage and unknown timezones with a closed code", () => {
    for (const bad of ["* * * * * *", "@daily", "nope", "61 * * * *", ""]) {
      expect(() => nextCronSlot(bad, "UTC", at("2026-01-01T00:00:00Z"))).toThrow(
        expect.objectContaining({ code: "invalid_cron" }),
      );
    }
    expect(() => nextCronSlot("0 9 * * *", "Mars/Base", at("2026-01-01T00:00:00Z"))).toThrow(
      expect.objectContaining({ code: "invalid_timezone" }),
    );
  });

  it("refuses a schedule that fires more often than the minimum interval", () => {
    expect(() => {
      assertCronNotTooFrequent("* * * * *", "UTC", at("2026-01-01T00:00:00Z"));
    }).toThrow(expect.objectContaining({ code: "interval_too_short" }));
    expect(() => {
      assertCronNotTooFrequent("*/5 * * * *", "UTC", at("2026-01-01T00:00:00Z"));
    }).not.toThrow();
    expect(() => parseIntervalMinutes("2")).toThrow(
      expect.objectContaining({ code: "interval_too_short" }),
    );
    expect(() => parseIntervalMinutes("1.5")).toThrow();
  });

  it("the error never carries the expression", () => {
    try {
      nextCronSlot("SECRET-EXPR", "UTC", at("2026-01-01T00:00:00Z"));
    } catch (error) {
      expect((error as Error).message).not.toContain("SECRET");
    }
  });
});

describe("dueSlots", () => {
  const ref = { kind: "cron", expression: "0 * * * *", timezone: "UTC" } as const;

  it("returns the planned slot when only it is due", () => {
    const r = dueSlots(ref, at("2026-01-01T10:00:00Z"), at("2026-01-01T10:00:30Z"));
    expect(iso(r.latestDue)).toBe("2026-01-01T10:00:00.000Z");
    expect(iso(r.next)).toBe("2026-01-01T11:00:00.000Z");
    expect(r.dueCount).toBe(1);
  });

  it("collapses many missed slots to the latest one", () => {
    const r = dueSlots(ref, at("2026-01-01T10:00:00Z"), at("2026-01-01T13:10:00Z"));
    expect(iso(r.latestDue)).toBe("2026-01-01T13:00:00.000Z");
    expect(iso(r.next)).toBe("2026-01-01T14:00:00.000Z");
    expect(r.dueCount).toBe(4);
  });

  it("an interval skips ahead arithmetically, even after years of downtime", () => {
    const r = dueSlots(
      { kind: "interval", expression: "10", timezone: "UTC" },
      at("2020-01-01T00:00:00Z"),
      at("2026-01-01T00:05:00Z"),
    );
    expect(r.latestDue.getTime()).toBeLessThanOrEqual(at("2026-01-01T00:05:00Z").getTime());
    expect(r.next?.getTime()).toBeGreaterThan(at("2026-01-01T00:05:00Z").getTime());
  });

  it("a one-off has no next slot", () => {
    const r = dueSlots(
      { kind: "once", expression: "x", timezone: "UTC" },
      at("2026-01-01T10:00:00Z"),
      at("2026-01-01T10:05:00Z"),
    );
    expect(r.next).toBeUndefined();
  });
});
