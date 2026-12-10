import { TransactionError } from "./errors.js";
import type { SqliteDatabase } from "./sqlite-database.js";

// A promise-returning callback would commit before its work finished, so the
// type turns it into `never` and the runtime check below backs it up.
type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * Runs `fn` in one write transaction: commit on success, roll back and
 * rethrow the original error on failure. Keep it short and synchronous: no
 * network or model calls inside. Nesting is rejected until a real need
 * for savepoints appears.
 */
export function withTransaction<T>(
  db: SqliteDatabase,
  fn: (db: SqliteDatabase) => SyncResult<T>,
): T {
  if (db.isTransaction) {
    throw new TransactionError("transaction_misuse", "A transaction is already open");
  }
  // IMMEDIATE takes the write lock up front, so a busy database fails here
  // instead of at the first write in the middle of the callback.
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    if (isThenable(result)) {
      discardOutcome(result);
      throw new TransactionError(
        "transaction_misuse",
        "A transaction callback must be synchronous",
      );
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    rollback(db, error);
    throw error;
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

// We reject this promise, so nobody will handle its failure: without this a
// later rejection would crash the process as unhandled.
function discardOutcome(promise: PromiseLike<unknown>): void {
  promise.then(undefined, () => undefined);
}

function rollback(db: SqliteDatabase, original: unknown): void {
  // A failed COMMIT may already have ended the transaction.
  if (!db.isTransaction) {
    return;
  }
  try {
    db.exec("ROLLBACK");
  } catch (rollbackError) {
    throw new TransactionError("rollback_failed", "Transaction rollback failed", {
      cause: new AggregateError([original, rollbackError], "Transaction and rollback both failed"),
    });
  }
}

/**
 * Joins the caller's transaction when one is open, otherwise opens one. For writes that must
 * commit together with their audit row (ADR-0041) and that are reached both directly and from
 * inside another repository's transaction. A nested call is part of the outer one: a failure
 * propagates and the outer rollback removes everything.
 */
export function withinTransaction<T>(
  db: SqliteDatabase,
  fn: (db: SqliteDatabase) => SyncResult<T>,
): T {
  return db.isTransaction ? fn(db) : withTransaction(db, fn);
}
