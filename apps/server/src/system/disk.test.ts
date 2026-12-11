import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DISK_CONFIG } from "../config/app-config.js";
import { startDiskWatch } from "./disk-watch.js";
import { evaluateDisk, type DiskProbe, type DiskUsage } from "./disk-usage.js";

const MB = 1024 * 1024;
const OK: DiskUsage = { dbBytes: 10 * MB, walBytes: MB, freeBytes: 50e9, freePercent: 50 };

describe("evaluateDisk", () => {
  it("warns only above a threshold", () => {
    expect(evaluateDisk(OK, DEFAULT_DISK_CONFIG)).toEqual([]);
    expect(
      evaluateDisk(
        { ...OK, dbBytes: 2000 * MB, walBytes: 300 * MB, freePercent: 4 },
        DEFAULT_DISK_CONFIG,
      ),
    ).toEqual(["db_size", "wal_size", "free_space"]);
  });

  it("treats 0 as off and an unknown size as no warning", () => {
    const off = { warnDbMb: 0, warnWalMb: 0, warnFreePercent: 0 };
    expect(evaluateDisk({ ...OK, dbBytes: 1e12, freePercent: 0 }, off)).toEqual([]);
    expect(
      evaluateDisk(
        { dbBytes: null, walBytes: null, freeBytes: null, freePercent: null },
        DEFAULT_DISK_CONFIG,
      ),
    ).toEqual([]);
  });
});

describe("disk watch", () => {
  function probeOf(read: () => DiskUsage): DiskProbe {
    return { read };
  }

  it("notifies once per crossing with fixed text, and again only after it recovered", () => {
    let usage: DiskUsage = { ...OK, dbBytes: 2000 * MB };
    const notify = vi.fn();
    const warn = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: vi.fn() };
    const watch = startDiskWatch({
      probe: probeOf(() => usage),
      thresholds: DEFAULT_DISK_CONFIG,
      notify,
      logger,
      setIntervalFn: () => ({ unref: () => undefined }),
      clearIntervalFn: () => undefined,
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ integration: "disk", code: "db_size" });
    expect(watch.runOnce()).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    usage = OK;
    watch.runOnce();
    usage = { ...OK, dbBytes: 2000 * MB };
    expect(watch.runOnce()).toEqual(["db_size"]);
    expect(notify).toHaveBeenCalledTimes(2);
    // Fixed fields only: no size, no path.
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/\d{4}|\//);
  });

  it("never throws out of a failing probe", () => {
    const error = vi.fn();
    const watch = startDiskWatch({
      probe: probeOf(() => {
        throw new Error("/private/path");
      }),
      thresholds: DEFAULT_DISK_CONFIG,
      notify: vi.fn(),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error, child: vi.fn() },
      setIntervalFn: () => ({ unref: () => undefined }),
      clearIntervalFn: () => undefined,
    });
    expect(watch.runOnce()).toEqual([]);
    expect(JSON.stringify(error.mock.calls)).not.toContain("private");
  });
});
