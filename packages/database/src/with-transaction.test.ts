import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TransactionError } from "./errors.js";
import { openDatabase } from "./open-database.js";
import type { SqliteDatabase } from "./sqlite-database.js";
import { withTransaction } from "./with-transaction.js";

let db: SqliteDatabase;

function countRows(table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get();
  return Number(row?.["total"]);
}

function insertNote(label: string): void {
  db.prepare("INSERT INTO note (label) VALUES (?)").run(label);
}

// The type forbids async callbacks, so tests cast to reach the runtime guard.
function asyncCallback(body: () => void): () => undefined {
  const callback = (): Promise<void> => {
    body();
    return Promise.resolve();
  };
  return callback as unknown as () => undefined;
}

function rejectingCallback(): () => undefined {
  const callback = (): Promise<void> => Promise.reject(new Error("late failure"));
  return callback as unknown as () => undefined;
}

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
});

afterEach(() => {
  db.close();
});

describe("withTransaction", () => {
  it("commits and returns the callback result", () => {
    const result = withTransaction(db, () => {
      insertNote("kept");
      return "done";
    });

    expect(result).toBe("done");
    expect(countRows("note")).toBe(1);
    expect(db.isTransaction).toBe(false);
  });

  it("rolls back and rethrows the exact original error", () => {
    const original = new Error("boom");
    let caught: unknown;

    try {
      withTransaction(db, () => {
        insertNote("discarded");
        throw original;
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(original);
    expect(countRows("note")).toBe(0);
    expect(db.isTransaction).toBe(false);
  });

  it("rejects nesting and leaves the outer transaction intact", () => {
    withTransaction(db, () => {
      insertNote("outer");
      expect(() => {
        withTransaction(db, () => undefined);
      }).toThrow(expect.objectContaining({ name: "TransactionError", code: "transaction_misuse" }));
    });

    expect(countRows("note")).toBe(1);
  });

  it("rejects an async callback at runtime and rolls back", () => {
    const callback = asyncCallback(() => {
      insertNote("too late");
    });

    expect(() => {
      withTransaction(db, callback);
    }).toThrow(TransactionError);

    expect(countRows("note")).toBe(0);
    expect(db.isTransaction).toBe(false);
  });

  it("does not leave an unhandled rejection when the async callback fails", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", record);

    expect(() => {
      withTransaction(db, rejectingCallback());
    }).toThrow(TransactionError);
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", record);

    expect(unhandled).toEqual([]);
  });

  it("surfaces a constraint that fails at COMMIT time and leaves no open transaction", () => {
    db.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
    db.exec(
      "CREATE TABLE child (parent_id INTEGER NOT NULL REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
    );

    expect(() => {
      withTransaction(db, () => {
        db.exec("INSERT INTO child (parent_id) VALUES (42)");
      });
    }).toThrow(/FOREIGN KEY/);

    expect(countRows("child")).toBe(0);
    expect(db.isTransaction).toBe(false);
  });

  it("allows a new transaction after a failed one", () => {
    expect(() => {
      withTransaction(db, () => {
        throw new Error("first fails");
      });
    }).toThrow("first fails");

    withTransaction(db, () => {
      insertNote("second");
    });

    expect(countRows("note")).toBe(1);
  });

  it("keeps bound parameter values out of error messages and inspected errors", () => {
    const canary = "CANARY-secret-value-91827";
    const failures: unknown[] = [];
    const capture = (fn: () => void): void => {
      try {
        fn();
      } catch (error) {
        failures.push(error);
      }
    };

    capture(() => {
      withTransaction(db, () => {
        withTransaction(db, () => undefined);
      });
    });
    capture(() => {
      withTransaction(db, () => {
        db.prepare("INSERT INTO note (id, label) VALUES (?, ?)").run(1, canary);
        db.prepare("INSERT INTO note (id, label) VALUES (?, ?)").run(1, canary);
      });
    });
    capture(() => {
      withTransaction(
        db,
        asyncCallback(() => {
          insertNote(canary);
        }),
      );
    });

    expect(failures).toHaveLength(3);
    for (const error of failures) {
      expect(error instanceof Error ? error.message : "").not.toContain(canary);
      expect(inspect(error, { depth: null, showHidden: true })).not.toContain(canary);
    }
  });
});
