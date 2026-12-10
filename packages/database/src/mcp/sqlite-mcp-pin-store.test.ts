import { createInMemoryMcpPinStore } from "@anton/domain";
import { afterEach, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runMcpPinStoreContract } from "../testing/mcp-pin-store-contract.js";
import { createSqliteMcpPinStore } from "./sqlite-mcp-pin-store.js";

const open: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function freshDatabase(): SqliteDatabase {
  const db = openDatabase({ path: ":memory:" });
  open.push(db);
  migrateDatabase(db);
  return db;
}

runMcpPinStoreContract("sqlite", () => createSqliteMcpPinStore(freshDatabase()));
runMcpPinStoreContract("in-memory", createInMemoryMcpPinStore);

it("migration 0016 refuses a malformed row at the SQL level and cascades tool rows", () => {
  const db = freshDatabase();
  const h = "c".repeat(64);
  expect(() => {
    db.exec(
      `INSERT INTO mcp_server_pins VALUES ('x', 'nothex', '${h}', '2026-01-01T00:00:00.000Z')`,
    );
  }).toThrow();
  db.exec(`INSERT INTO mcp_server_pins VALUES ('x', '${h}', '${h}', '2026-01-01T00:00:00.000Z')`);
  expect(() => {
    db.exec(`INSERT INTO mcp_tool_pins VALUES ('x', 't', '${h}', 'trusted', '')`);
  }).toThrow();
  expect(() => {
    db.exec(`INSERT INTO mcp_tool_pins VALUES ('nope', 't', '${h}', 'approved', '')`);
  }).toThrow();
  db.exec(`INSERT INTO mcp_tool_pins VALUES ('x', 't', '${h}', 'approved', '')`);
  db.exec("DELETE FROM mcp_server_pins WHERE server_id = 'x'");
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_pins").get()).toEqual({ n: 0 });
});

it("a stored suspicious code outside the closed list is corruption, not data", () => {
  const db = freshDatabase();
  const h = "c".repeat(64);
  db.exec(`INSERT INTO mcp_server_pins VALUES ('x', '${h}', '${h}', '2026-01-01T00:00:00.000Z')`);
  db.exec(`INSERT INTO mcp_tool_pins VALUES ('x', 't', '${h}', 'needs_review', 'made_up')`);
  expect(() => createSqliteMcpPinStore(db).get("x")).toThrow(/stored row/i);
});

it("a failure in the middle of a save leaves the old pin intact", () => {
  const db = freshDatabase();
  const store = createSqliteMcpPinStore(db);
  const h = "c".repeat(64);
  const tool = (name: string) => ({
    name,
    definitionHash: h,
    status: "approved" as const,
    suspiciousCodes: [],
  });
  const base = {
    serverId: "x",
    identityHash: h,
    toolListHash: h,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  store.save({ ...base, tools: [tool("keep")] });
  // Fails on the second tool insert, after the upsert and the delete already ran.
  db.exec(`CREATE TRIGGER boom BEFORE INSERT ON mcp_tool_pins WHEN NEW.tool_name = 'boom'
           BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  expect(() =>
    store.save({ ...base, toolListHash: "d".repeat(64), tools: [tool("a"), tool("boom")] }),
  ).toThrow();
  const after = store.get("x");
  expect(after?.toolListHash).toBe(h);
  expect(after?.tools.map((t) => t.name)).toEqual(["keep"]);
});

it("a non-constraint SQL failure is not mislabelled invalid_mcp_pin", () => {
  const db = freshDatabase();
  const store = createSqliteMcpPinStore(db);
  const h = "c".repeat(64);
  db.exec(
    `CREATE TRIGGER boom BEFORE INSERT ON mcp_server_pins BEGIN SELECT RAISE(ABORT, 'boom'); END`,
  );
  // A trigger ABORT is a constraint-class error, so use a closed handle for the other class.
  db.close();
  open.pop();
  try {
    store.save({
      serverId: "x",
      identityHash: h,
      toolListHash: h,
      updatedAt: "2026-01-01T00:00:00.000Z",
      tools: [],
    });
    expect.unreachable("should throw");
  } catch (error) {
    expect((error as { code?: string }).code).not.toBe("invalid_mcp_pin");
  }
});
