import { describe, expect, it } from "vitest";
import { inspect } from "node:util";
import { DatabaseError, MigrationError, safeCause, TransactionError } from "./errors.js";

describe("database errors", () => {
  it("carries the code, the class name and the cause", () => {
    const cause = new Error("original");

    const error = new MigrationError("migration_failed", "Migration 0001 failed", { cause });

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error.code).toBe("migration_failed");
    expect(error.name).toBe("MigrationError");
    expect(error.cause).toBe(cause);
  });

  it("keeps TransactionError a DatabaseError", () => {
    const error = new TransactionError("transaction_misuse", "nested");

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error.name).toBe("TransactionError");
  });
});

describe("safeCause", () => {
  it("keeps only the class name and a short code", () => {
    const original = Object.assign(
      new TypeError("EPERM: open '/Users/someone/secret/anton.sqlite'"),
      {
        code: "EPERM",
        path: "/Users/someone/secret/anton.sqlite",
      },
    );

    const cause = safeCause(original);

    expect(cause).toEqual({ name: "TypeError", code: "EPERM" });
    expect(inspect(cause, { depth: null, showHidden: true })).not.toContain("someone");
  });

  it("omits a code that is not a short constant and survives non-errors", () => {
    expect(safeCause(Object.assign(new Error("x"), { code: "/tmp/leak path" }))).toEqual({
      name: "Error",
    });
    expect(safeCause("a string with /tmp/path")).toEqual({ name: "UnknownError" });
    expect(safeCause(null)).toEqual({ name: "UnknownError" });
  });
});
