import { withTransaction, type SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator } from "@anton/domain";
import { z } from "zod";
import {
  CATCH_UP_POLICIES,
  PAUSE_REASONS,
  SCHEDULE_KINDS,
  ScheduleError,
  type NewSchedule,
  type Schedule,
} from "./schedule.js";

const isoSchema = z.string().refine((v) => new Date(v).toISOString() === v);

const rowSchema = z.object({
  id: z.string(),
  kind: z.enum(SCHEDULE_KINDS),
  expression: z.string(),
  timezone: z.string(),
  message: z.string(),
  enabled: z.number().int(),
  catch_up: z.enum(CATCH_UP_POLICIES),
  next_run_at: isoSchema.nullable(),
  last_run_at: isoSchema.nullable(),
  resumed_at: isoSchema.nullable(),
  consecutive_dead_letters: z.number().int(),
  pause_reason: z.enum(PAUSE_REASONS).nullable(),
  created_by_run_id: z.string().nullable(),
  created_at: isoSchema,
  updated_at: isoSchema,
});

function toSchedule(row: unknown): Schedule {
  const parsed = rowSchema.safeParse(row);
  if (!parsed.success) throw new ScheduleError("corrupt_row", "A stored schedule is not valid");
  const r = parsed.data;
  return {
    id: r.id,
    kind: r.kind,
    expression: r.expression,
    timezone: r.timezone,
    message: r.message,
    enabled: r.enabled === 1,
    catchUp: r.catch_up,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    resumedAt: r.resumed_at,
    consecutiveDeadLetters: r.consecutive_dead_letters,
    pauseReason: r.pause_reason,
    createdByRunId: r.created_by_run_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Every method is one atomic SQL step. Compare-and-swap on `next_run_at` keeps ticks safe. */
export interface ScheduleStore {
  /** Inserts unless `limit` ENABLED schedules already exist (paused ones do not count). */
  create(input: NewSchedule, limit: number): Schedule | undefined;
  get(id: string): Schedule | undefined;
  list(): readonly Schedule[];
  /** Enabled schedules with a next run at or before `now`, oldest first, at most `limit`. */
  due(now: Date, limit: number): readonly Schedule[];
  /**
   * After a slot was enqueued or skipped. False when the schedule changed since it was read
   * (paused, deleted or advanced by another tick), which is never an error.
   */
  advance(
    id: string,
    expectedNext: string,
    update: { readonly nextRunAt: string | null; readonly lastRunAt: string | null },
  ): boolean;
  pause(id: string, reason: "user" | "dead_letters"): boolean;
  /** Re-enables with a fresh next run, a cleared failure counter and a new resume time. */
  resume(id: string, nextRunAt: string | null): boolean;
  delete(id: string): boolean;
  /** Counts a dead-lettered job. Returns the new count, or undefined when the schedule is gone. */
  recordDeadLetter(id: string): number | undefined;
  resetDeadLetters(id: string): void;
  /** Runs `fn` in one write transaction (a throw rolls everything back). Not for nesting. */
  transaction<T>(fn: () => T): T;
}

export function createSqliteScheduleStore(
  db: SqliteDatabase,
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
): ScheduleStore {
  const stamp = (): string => deps.clock.now().toISOString();
  const read = (id: string): Schedule | undefined => {
    const row = db.prepare("SELECT * FROM schedules WHERE id = ?").get(id);
    return row === undefined ? undefined : toSchedule(row);
  };
  return {
    create(input, limit) {
      return withTransaction(db, (): Schedule | undefined => {
        const count = db.prepare("SELECT count(*) AS c FROM schedules WHERE enabled = 1").get();
        if (Number(count?.["c"] ?? 0) >= limit) return undefined;
        const id = deps.ids.next("sch");
        const now = stamp();
        db.prepare(
          `INSERT INTO schedules (id, kind, expression, timezone, message, enabled, catch_up,
             next_run_at, last_run_at, consecutive_dead_letters, pause_reason, created_by_run_id,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, 0, NULL, ?, ?, ?)`,
        ).run(
          id,
          input.kind,
          input.expression,
          input.timezone,
          input.message,
          input.catchUp,
          input.nextRunAt,
          input.createdByRunId,
          now,
          now,
        );
        return read(id);
      });
    },
    get: read,
    list() {
      return db
        .prepare("SELECT * FROM schedules ORDER BY created_at, id")
        .all()
        .map((row) => toSchedule(row));
    },
    due(now, limit) {
      return db
        .prepare(
          `SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
           ORDER BY next_run_at, id LIMIT ?`,
        )
        .all(now.toISOString(), limit)
        .map((row) => toSchedule(row));
    },
    advance(id, expectedNext, update) {
      const result = db
        .prepare(
          `UPDATE schedules SET next_run_at = ?, last_run_at = COALESCE(?, last_run_at), updated_at = ?
           WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
        )
        .run(update.nextRunAt, update.lastRunAt, stamp(), id, expectedNext);
      return Number(result.changes) === 1;
    },
    pause(id, reason) {
      const result = db
        .prepare(
          "UPDATE schedules SET enabled = 0, pause_reason = ?, updated_at = ? WHERE id = ? AND enabled = 1",
        )
        .run(reason, stamp(), id);
      return Number(result.changes) === 1;
    },
    resume(id, nextRunAt) {
      const result = db
        .prepare(
          `UPDATE schedules SET enabled = 1, pause_reason = NULL, consecutive_dead_letters = 0,
             next_run_at = ?, resumed_at = ?, updated_at = ? WHERE id = ? AND enabled = 0`,
        )
        .run(nextRunAt, stamp(), stamp(), id);
      return Number(result.changes) === 1;
    },
    delete(id) {
      return Number(db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes) === 1;
    },
    recordDeadLetter(id) {
      return withTransaction(db, (): number | undefined => {
        const result = db
          .prepare(
            "UPDATE schedules SET consecutive_dead_letters = consecutive_dead_letters + 1, updated_at = ? WHERE id = ?",
          )
          .run(stamp(), id);
        if (Number(result.changes) !== 1) return undefined;
        return read(id)?.consecutiveDeadLetters;
      });
    },
    transaction: (fn) => withTransaction(db, fn as () => never),
    resetDeadLetters(id) {
      db.prepare(
        "UPDATE schedules SET consecutive_dead_letters = 0 WHERE id = ? AND consecutive_dead_letters <> 0",
      ).run(id);
    },
  };
}
