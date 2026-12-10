import { createSqliteJobQueue, type JobQueue, type SqliteJobQueueDeps } from "../index.js";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator, IdPrefix } from "@anton/domain";

export interface TestClock extends Clock {
  advance(ms: number): void;
}

export function createTestClock(start = "2026-01-01T00:00:00.000Z"): TestClock {
  let time = new Date(start).getTime();
  return {
    now: () => new Date(time),
    advance: (ms) => {
      time += ms;
    },
  };
}

export function createTestIds(): IdGenerator {
  let n = 0;
  return {
    next: (prefix: IdPrefix) => {
      n += 1;
      return `${prefix}_T${String(n).padStart(8, "0")}`;
    },
  };
}

export function openTestQueue(
  path = ":memory:",
  clock: Clock = createTestClock(),
  ids: IdGenerator = createTestIds(),
  extra: Partial<SqliteJobQueueDeps> = {},
): { db: SqliteDatabase; queue: JobQueue; clock: Clock } {
  const db = openDatabase({ path });
  migrateDatabase(db);
  return { db, queue: createSqliteJobQueue(db, { clock, ids, ...extra }), clock };
}
