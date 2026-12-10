import { expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import { migrateDatabase } from "./migrate-database.js";

it("migration 0012 creates event_dedupe and refuses a malformed row", () => {
  const db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  db.exec("INSERT INTO event_dedupe VALUES ('e1','t','2026-01-01T00:00:00.000Z')");
  expect(() => {
    db.exec("INSERT INTO event_dedupe VALUES ('e2','t','yesterday')");
  }).toThrow();
  expect(() => {
    db.exec("INSERT INTO event_dedupe VALUES ('e1','t','2026-01-01T00:00:00.000Z')");
  }).toThrow();
  // The same id under another type is a different event.
  db.exec("INSERT INTO event_dedupe VALUES ('e1','u','2026-01-01T00:00:00.000Z')");
  db.close();
});
