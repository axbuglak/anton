import { describe, expect, it } from "vitest";
import { planRetention } from "./retention.js";
import type { BackupEntry } from "./retention.js";

const entry = (iso: string): BackupEntry => ({ name: iso, createdAt: new Date(iso) });
const names = (entries: readonly BackupEntry[]): string[] => entries.map((e) => e.name);

describe("planRetention", () => {
  it("keeps the newest backup of each of the last N days", () => {
    const entries = [
      entry("2026-03-10T01:00:00.000Z"),
      entry("2026-03-10T09:00:00.000Z"),
      entry("2026-03-09T09:00:00.000Z"),
      entry("2026-03-08T09:00:00.000Z"),
    ];
    const plan = planRetention(entries, { keepDaily: 2, keepWeekly: 0 });
    expect(names(plan.keep)).toEqual(["2026-03-10T09:00:00.000Z", "2026-03-09T09:00:00.000Z"]);
    expect(plan.remove).toHaveLength(2);
  });

  it("adds one backup per older week", () => {
    // 2026-03-02 is a Monday. Weeks: 03-02, 02-23, 02-16.
    const entries = [
      entry("2026-03-04T10:00:00.000Z"),
      entry("2026-03-03T10:00:00.000Z"),
      entry("2026-02-27T10:00:00.000Z"),
      entry("2026-02-24T10:00:00.000Z"),
      entry("2026-02-17T10:00:00.000Z"),
    ];
    const plan = planRetention(entries, { keepDaily: 1, keepWeekly: 2 });
    expect(names(plan.keep)).toEqual(["2026-03-04T10:00:00.000Z", "2026-02-27T10:00:00.000Z"]);
  });

  it("counts days that have a backup, so a pause does not expire everything", () => {
    const entries = [entry("2026-03-10T00:00:00.000Z"), entry("2026-01-01T00:00:00.000Z")];
    expect(planRetention(entries, { keepDaily: 2, keepWeekly: 0 }).remove).toEqual([]);
  });

  it("does not depend on input order and handles an empty list", () => {
    const a = entry("2026-03-10T00:00:00.000Z");
    const b = entry("2026-03-09T00:00:00.000Z");
    expect(names(planRetention([b, a], { keepDaily: 1, keepWeekly: 0 }).keep)).toEqual([a.name]);
    expect(planRetention([], { keepDaily: 1, keepWeekly: 0 })).toEqual({ keep: [], remove: [] });
  });

  it("rejects a policy that could delete the newest backup", () => {
    expect(() => planRetention([], { keepDaily: 0, keepWeekly: 1 })).toThrow(RangeError);
    expect(() => planRetention([], { keepDaily: 1, keepWeekly: -1 })).toThrow(RangeError);
    expect(() => planRetention([], { keepDaily: 1.5, keepWeekly: 1 })).toThrow(RangeError);
  });
});
