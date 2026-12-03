import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RUN_ERROR_CODE_VALUES,
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  TRANSIENT_RUN_STATUSES,
} from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SELECT_ACTIVE_RUN_SQL } from "../chat/sqlite-run-repository.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

// The SQL repeats the domain lists as literals (a migration must not import code). These tests
// fail when one side changes without the other.

const MIGRATION_SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0002_runs.sql"), "utf8").replace(
  /--.*$/gm,
  "",
);

/** Every `<column> IN ('a', 'b')` list of the migration, in file order, keyed by its column. */
function inListsOf(column: string): string[][] {
  const pattern = new RegExp(`\\b${column}\\s+IN\\s*\\(([^()]*)\\)`, "g");
  return [...MIGRATION_SQL.matchAll(pattern)].map((match) =>
    (match[1] ?? "").split(",").map((item) => item.trim().replace(/^'|'$/g, "")),
  );
}

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
});

afterEach(() => {
  db.close();
});

describe("migration 0002 and the domain lists", () => {
  it("lists every run status, in order, in the run and history CHECKs", () => {
    // runs.status, run_transitions.from_status and run_transitions.to_status
    const lists = [
      ...inListsOf("status").slice(0, 1),
      ...inListsOf("from_status"),
      ...inListsOf("to_status"),
    ];

    expect(lists).toHaveLength(3);
    for (const list of lists) {
      expect(list).toEqual([...RUN_STATUSES]);
    }
  });

  it("lists the transient statuses, in the domain order, in the partial index predicate", () => {
    const indexSql = MIGRATION_SQL.slice(MIGRATION_SQL.indexOf("CREATE UNIQUE INDEX"));
    const predicate = /WHERE\s+status\s+IN\s*\(([^()]*)\)/.exec(indexSql)?.[1] ?? "";

    const list = predicate.split(",").map((item) => item.trim().replace(/^'|'$/g, ""));

    expect(list).toEqual([...TRANSIENT_RUN_STATUSES]);
  });

  it("lists the terminal statuses in the completed_at CHECK", () => {
    const terminalList = inListsOf("status").find((list) => !list.includes("received"));

    expect(terminalList).toEqual([...TERMINAL_RUN_STATUSES]);
  });

  it("lists every run error code in the error_code CHECK", () => {
    const lists = inListsOf("error_code");

    expect(lists).toHaveLength(1);
    expect(lists[0]).toEqual([...RUN_ERROR_CODE_VALUES]);
  });

  it("serves findActiveByConversation from the partial unique index", () => {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${SELECT_ACTIVE_RUN_SQL}`)
      .all("conv_1")
      .map((row) => String(row["detail"]))
      .join(" ");

    expect(plan).toContain("runs_one_active_per_conversation");
  });
});
