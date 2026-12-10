import { withTransaction, type SqliteDatabase } from "@anton/database";
import type { Clock } from "@anton/domain";
import { z } from "zod";
import { MAX_IDEMPOTENCY_KEY_CHARS, jobTypeSchema, JobError, type Job } from "./job.js";

export interface EffectResult {
  /** False when the marker already existed: the effect was skipped. */
  readonly executed: boolean;
}

/**
 * Completion markers for handlers that act. A job can be delivered twice (a crash after the
 * effect but before `complete`, a replay after a lease loss, a manual retry), so a handler asks
 * the guard instead of acting directly.
 *
 * - `runAtomic`: for effects that live in this SQLite database. The effect and the marker commit
 *   in ONE transaction, so a crash leaves neither or both. Exactly once.
 * - `runChecked`: for effects outside the database (a file, a message). The marker is written
 *   after the effect, so a crash in between repeats it once more: at least once. Use it only when
 *   the target also accepts the key (an `If-None-Match`, a dedupe id) or can safely repeat.
 */
export interface EffectGuard {
  hasCompleted(scope: string, key: string): boolean;
  /** `effect` must be synchronous and may write through the given handle (same transaction). */
  runAtomic(scope: string, key: string, effect: (db: SqliteDatabase) => void): EffectResult;
  runChecked(scope: string, key: string, effect: () => Promise<void>): Promise<EffectResult>;
}

const keySchema = z.string().min(1).max(MAX_IDEMPOTENCY_KEY_CHARS);

/** The key a handler uses: the job's own idempotency key, else its id (stable across retries). */
export function effectKey(job: Pick<Job, "id" | "idempotencyKey">): string {
  return job.idempotencyKey ?? job.id;
}

export function createEffectGuard(
  db: SqliteDatabase,
  deps: { readonly clock: Clock },
): EffectGuard {
  const check = (scope: string, key: string): void => {
    if (!jobTypeSchema.safeParse(scope).success || !keySchema.safeParse(key).success) {
      throw new JobError("invalid_input", "Invalid effect scope or key");
    }
  };
  const exists = (scope: string, key: string): boolean =>
    db
      .prepare(
        "SELECT 1 AS present FROM job_effect_markers WHERE scope = ? AND idempotency_key = ?",
      )
      .get(scope, key) !== undefined;
  const mark = (scope: string, key: string): void => {
    db.prepare(
      "INSERT OR IGNORE INTO job_effect_markers (scope, idempotency_key, completed_at) VALUES (?, ?, ?)",
    ).run(scope, key, deps.clock.now().toISOString());
  };

  return {
    hasCompleted(scope, key) {
      check(scope, key);
      return exists(scope, key);
    },
    runAtomic(scope, key, effect) {
      check(scope, key);
      return withTransaction(db, (tx): EffectResult => {
        if (exists(scope, key)) return { executed: false };
        effect(tx);
        mark(scope, key);
        return { executed: true };
      });
    },
    async runChecked(scope, key, effect) {
      check(scope, key);
      if (exists(scope, key)) return { executed: false };
      await effect();
      mark(scope, key);
      return { executed: true };
    },
  };
}
