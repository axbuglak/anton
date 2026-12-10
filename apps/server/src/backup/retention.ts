export interface BackupEntry {
  readonly name: string;
  readonly createdAt: Date;
}

export interface RetentionPolicy {
  /** Newest backup of each of the last N UTC days that have a backup. */
  readonly keepDaily: number;
  /** Newest backup of each of the last M ISO weeks (Monday start, UTC) that have a backup. */
  readonly keepWeekly: number;
}

export interface RetentionPlan {
  readonly keep: readonly BackupEntry[];
  readonly remove: readonly BackupEntry[];
}

const MS_PER_DAY = 86_400_000;
const DAYS_PER_WEEK = 7;
const MONDAY_OFFSET_FROM_SUNDAY_START = 6;

export function isValidRetentionPolicy(policy: RetentionPolicy): boolean {
  return (
    Number.isInteger(policy.keepDaily) &&
    Number.isInteger(policy.keepWeekly) &&
    policy.keepDaily >= 1 &&
    policy.keepWeekly >= 0
  );
}

/**
 * Pure. Keeps the newest backup of each of the last `keepDaily` days and of each of the last
 * `keepWeekly` weeks, counted over days and weeks that actually have a backup, so a pause in
 * backups never makes the older ones expire early. The newest backup is always kept
 * (keepDaily >= 1). Throws on an invalid policy rather than deleting everything.
 */
export function planRetention(
  entries: readonly BackupEntry[],
  policy: RetentionPolicy,
): RetentionPlan {
  if (!isValidRetentionPolicy(policy)) {
    throw new RangeError("keepDaily must be an integer >= 1 and keepWeekly an integer >= 0");
  }
  const newestFirst = [...entries].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.name.localeCompare(a.name),
  );
  const kept = new Set<BackupEntry>();
  pickNewestPerBucket(newestFirst, dayKey, policy.keepDaily, kept);
  pickNewestPerBucket(newestFirst, weekKey, policy.keepWeekly, kept);
  return {
    keep: newestFirst.filter((entry) => kept.has(entry)),
    remove: newestFirst.filter((entry) => !kept.has(entry)),
  };
}

function pickNewestPerBucket(
  newestFirst: readonly BackupEntry[],
  bucketOf: (date: Date) => string,
  limit: number,
  kept: Set<BackupEntry>,
): void {
  const seen = new Set<string>();
  for (const entry of newestFirst) {
    const bucket = bucketOf(entry.createdAt);
    if (seen.has(bucket)) {
      continue;
    }
    if (seen.size >= limit) {
      return;
    }
    seen.add(bucket);
    kept.add(entry);
  }
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function weekKey(date: Date): string {
  const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const sinceMonday = (date.getUTCDay() + MONDAY_OFFSET_FROM_SUNDAY_START) % DAYS_PER_WEEK;
  return dayKey(new Date(dayStart - sinceMonday * MS_PER_DAY));
}
