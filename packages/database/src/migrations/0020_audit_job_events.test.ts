import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const OLD = "2020-01-01T00:00:00.000Z";
const T0 = "2026-03-04T05:06:07.089Z";

describe("migration 0020 (job and schedule audit events)", () => {
  it("keeps rows, seq and the counter after a prune, keeps the triggers, accepts the new types", () => {
    const db = openDatabase({ path: ":memory:" });
    const older = mkdtempSync(join(tmpdir(), "anton-mig-"));
    for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (name < "0020") copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(older, name));
    }
    migrateDatabase(db, { migrationsDir: older });
    rmSync(older, { recursive: true, force: true });
    const insert = (id: string, at: string): void => {
      db.exec(
        `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES ('${id}', '${at}', 'user', 'run.started', 'run', 'run_1', '{"conversationId":"conv_1"}')`,
      );
    };
    insert("aud_old", OLD);
    insert("aud_a", T0);
    insert("aud_top", OLD);
    // A prune through the retention gate removes the top row: the counter stays above the highest row.
    db.exec(`UPDATE audit_retention_gate SET cutoff = '2021-01-01T00:00:00.000Z'`);
    db.exec(`DELETE FROM audit_events WHERE id IN ('aud_old', 'aud_top')`);
    db.exec(`UPDATE audit_retention_gate SET cutoff = NULL`);
    const before = db.prepare("SELECT * FROM audit_events ORDER BY seq").all();
    expect(before).toHaveLength(1);
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'").get()).toEqual(
      {
        seq: 3,
      },
    );

    migrateDatabase(db);

    expect(db.prepare("SELECT * FROM audit_events ORDER BY seq").all()).toEqual(before);
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'").get()).toEqual(
      {
        seq: 3,
      },
    );
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_new', '${T0}', 'user', 'job.cancelled', 'job', 'job_ABC',
               '{"outcome":"cancelled"}')`,
    );
    // The counter was carried over: the next row is 4, never a reused 2 or 3.
    expect(db.prepare("SELECT seq FROM audit_events WHERE id = 'aud_new'").get()).toEqual({
      seq: 4,
    });
    expect(() => {
      db.exec("UPDATE audit_events SET actor = 'user'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
  });
});

describe("migration 0020 (resource types)", () => {
  it("accepts the job and schedule resource types and still refuses an unknown event type", () => {
    const db = openDatabase({ path: ":memory:" });
    migrateDatabase(db);
    const insert = (type: string, resource: string, id: string): void => {
      db.exec(
        `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES ('aud_${type.replace(".", "")}', '${T0}', 'user', '${type}', '${resource}', '${id}', '{}')`,
      );
    };
    insert("schedule.paused", "schedule", "sch_ABC");
    insert("job.retried", "job", "job_ABC");
    expect(() => {
      insert("job.exploded", "job", "job_ABC");
    }).toThrow();
  });
});
