import { statSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { DiskWarningCode } from "@anton/shared";
import type { DiskConfig } from "../config/app-config.js";

const BYTES_PER_MB = 1024 * 1024;
const PERCENT = 100;
const IN_MEMORY_DATABASE = ":memory:";

export interface DiskUsage {
  readonly dbBytes: number | null;
  readonly walBytes: number | null;
  readonly freeBytes: number | null;
  readonly freePercent: number | null;
}

/** Reads sizes. A port, so tests need no real disk. A failed read is `null`, never an error text. */
export interface DiskProbe {
  read(): DiskUsage;
}

function sizeOf(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** Sizes of the database file, its `-wal` file and the free space of the data directory. */
export function createDiskProbe(databasePath: string): DiskProbe {
  return {
    read: () => {
      if (databasePath === IN_MEMORY_DATABASE) {
        return { dbBytes: null, walBytes: null, freeBytes: null, freePercent: null };
      }
      let freeBytes: number | null = null;
      let freePercent: number | null = null;
      try {
        const fs = statfsSync(dirname(databasePath));
        freeBytes = fs.bavail * fs.bsize;
        freePercent = fs.blocks === 0 ? null : (fs.bavail / fs.blocks) * PERCENT;
      } catch {
        // Unreadable: reported as unknown.
      }
      return {
        dbBytes: sizeOf(databasePath),
        walBytes: sizeOf(`${databasePath}-wal`),
        freeBytes,
        freePercent,
      };
    },
  };
}

/** Which thresholds are crossed. A threshold of 0 is off, and an unknown size never warns. */
export function evaluateDisk(usage: DiskUsage, thresholds: DiskConfig): readonly DiskWarningCode[] {
  const warnings: DiskWarningCode[] = [];
  if (
    thresholds.warnDbMb > 0 &&
    usage.dbBytes !== null &&
    usage.dbBytes > thresholds.warnDbMb * BYTES_PER_MB
  ) {
    warnings.push("db_size");
  }
  if (
    thresholds.warnWalMb > 0 &&
    usage.walBytes !== null &&
    usage.walBytes > thresholds.warnWalMb * BYTES_PER_MB
  ) {
    warnings.push("wal_size");
  }
  if (
    thresholds.warnFreePercent > 0 &&
    usage.freePercent !== null &&
    usage.freePercent < thresholds.warnFreePercent
  ) {
    warnings.push("free_space");
  }
  return warnings;
}
