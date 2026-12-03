import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARGUMENTS_HASH_LENGTH,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_STORED_TOOL_ID_LENGTH,
  TERMINAL_TOOL_EXECUTION_STATUSES,
  TOOL_EXECUTION_STATUSES,
  TOOL_FAILURE_CODES,
  TOOL_REJECTION_REASONS,
} from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTERRUPT_RUNNING_SQL } from "../chat/sqlite-tool-execution-repository.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

// The SQL repeats the domain lists as literals (a migration must not import code). These tests
// fail when one side changes without the other.

const MIGRATION_SQL = readFileSync(
  join(DEFAULT_MIGRATIONS_DIR, "0003_tool_executions.sql"),
  "utf8",
).replace(/--.*$/gm, "");

/** Every `<column> IN ('a', 'b')` list of the migration, in file order. */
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

describe("migration 0003 and the domain lists", () => {
  it("lists every tool execution status, in order, in the status CHECK", () => {
    const lists = inListsOf("status");

    expect(lists[0]).toEqual([...TOOL_EXECUTION_STATUSES]);
  });

  it("keeps the domain's terminal statuses as the statuses other than running", () => {
    expect(TERMINAL_TOOL_EXECUTION_STATUSES).toEqual(
      TOOL_EXECUTION_STATUSES.filter((status) => status !== "running"),
    );
  });

  it("lists every rejection reason in the rejection_reason CHECK", () => {
    const lists = inListsOf("rejection_reason");

    expect(lists).toHaveLength(1);
    expect(lists[0]).toEqual([...TOOL_REJECTION_REASONS]);
  });

  it("lists every failure code in the failure_code CHECK", () => {
    const lists = inListsOf("failure_code");

    expect(lists).toHaveLength(1);
    expect(lists[0]).toEqual([...TOOL_FAILURE_CODES]);
  });

  it("states the length limits the domain validates", () => {
    expect(MIGRATION_SQL).toContain(
      `length(idempotency_key) BETWEEN 1 AND ${String(MAX_IDEMPOTENCY_KEY_LENGTH)}`,
    );
    expect(MIGRATION_SQL).toContain(
      `length(tool_id) BETWEEN 1 AND ${String(MAX_STORED_TOOL_ID_LENGTH)}`,
    );
    expect(MIGRATION_SQL).toContain(`length(arguments_hash) = ${String(ARGUMENTS_HASH_LENGTH)}`);
  });

  it("accepts a lowercase hex hash and refuses every other character in it", () => {
    const insertWithHash = (hash: string): void => {
      db.exec(
        `INSERT INTO conversations (id, title, created_at, updated_at)
         VALUES ('conv_1', 't', '2026-03-04T05:06:07.089Z', '2026-03-04T05:06:07.089Z')`,
      );
      db.exec(
        `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at)
         VALUES ('run_1', 'conv_1', 'received', 'fake', '2026-03-04T05:06:07.089Z', '2026-03-04T05:06:07.089Z')`,
      );
      db.prepare(
        `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
         VALUES ('exec_1', 'run_1', 'k', 'a', 'running', ?, '2026-03-04T05:06:07.089Z')`,
      ).run(hash);
    };

    expect(() => {
      insertWithHash("0123456789abcdef".repeat(4));
    }).not.toThrow();
  });

  it.each(["g", "G", "A", " ", "-", "١"])("refuses %j in a hash", (character) => {
    db.exec(
      `INSERT INTO conversations (id, title, created_at, updated_at)
       VALUES ('conv_1', 't', '2026-03-04T05:06:07.089Z', '2026-03-04T05:06:07.089Z')`,
    );
    db.exec(
      `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at)
       VALUES ('run_1', 'conv_1', 'received', 'fake', '2026-03-04T05:06:07.089Z', '2026-03-04T05:06:07.089Z')`,
    );
    const hash = `${"a".repeat(ARGUMENTS_HASH_LENGTH - 1)}${character}`;

    expect(() => {
      db.prepare(
        `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
         VALUES ('exec_1', 'run_1', 'k', 'a', 'running', ?, '2026-03-04T05:06:07.089Z')`,
      ).run(hash);
    }).toThrow(/CHECK constraint failed/);
  });

  it("serves the running-row scan from the partial index", () => {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${INTERRUPT_RUNNING_SQL}`)
      .all("2026-03-04T05:06:07.089Z")
      .map((row) => String(row["detail"]))
      .join(" ");

    expect(plan).toContain("tool_executions_running");
  });

  it("serves the listing of a run from the by-run index", () => {
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM tool_executions WHERE run_id = ? ORDER BY started_at ASC, id ASC",
      )
      .all("run_1")
      .map((row) => String(row["detail"]))
      .join(" ");

    expect(plan).toContain("tool_executions_by_run");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});
