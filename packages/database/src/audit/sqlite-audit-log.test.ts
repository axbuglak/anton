import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AUDIT_ACTORS,
  AUDIT_EVENT_TYPES,
  AUDIT_RESOURCE_TYPES,
  AuditError,
  MAX_AUDIT_METADATA_CHARS,
  createInMemoryAuditLog,
  type AuditLog,
  type AuditRetention,
  type Clock,
  type IdGenerator,
  type NewAuditEvent,
} from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_DIR } from "../migrations/load-migrations.js";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createSqliteAuditLog } from "./sqlite-audit-log.js";

const HASH = "a".repeat(64);
const SECRET = "sk-CANARY-0123456789abcdef";
const T0 = Date.parse("2026-03-04T05:06:07.000Z");
const DAY = 24 * 60 * 60 * 1000;

interface Rig {
  readonly log: AuditLog & AuditRetention;
  readonly db: SqliteDatabase | undefined;
  readonly advance: (ms: number) => void;
  readonly failures: string[];
}

function makeClockAndIds() {
  let now = T0;
  const clock: Clock = { now: () => new Date(now) };
  let n = 0;
  const ids: IdGenerator = {
    next: (prefix) => {
      n += 1;
      return `${prefix}_${String(n).padStart(6, "0")}`;
    },
  };
  return {
    clock,
    ids,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const openDatabases: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close();
});

function sqliteRig(): Rig {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  const { clock, ids, advance } = makeClockAndIds();
  const failures: string[] = [];
  return {
    log: createSqliteAuditLog(db, {
      clock,
      ids,
      onFailure: (code, type) => failures.push(`${code}:${type}`),
    }),
    db,
    advance,
    failures,
  };
}

function memoryRig(): Rig {
  const { clock, ids, advance } = makeClockAndIds();
  const failures: string[] = [];
  return {
    log: createInMemoryAuditLog({
      clock,
      ids,
      onFailure: (code, type) => failures.push(`${code}:${type}`),
    }),
    db: undefined,
    advance,
    failures,
  };
}

function runStarted(runId: string): NewAuditEvent {
  return {
    type: "run.started",
    actor: "user",
    resourceType: "run",
    resourceId: runId,
    runId,
    metadata: { conversationId: "conv_1" },
  };
}

// One contract, both implementations.
describe.each([
  ["sqlite", sqliteRig],
  ["in-memory", memoryRig],
])("audit log contract (%s)", (_name, makeRig) => {
  it("lists a run's timeline oldest first, with filters, limit and cursor", () => {
    const { log, advance } = makeRig();
    log.record(runStarted("run_a"));
    advance(1000);
    log.record(runStarted("run_b"));
    advance(1000);
    log.record({
      type: "model.used",
      actor: "system",
      resourceType: "run",
      resourceId: "run_a",
      runId: "run_a",
      metadata: { providerId: "fake" },
    });
    expect(log.list({ runId: "run_a" }).items.map((e) => e.type)).toEqual([
      "run.started",
      "model.used",
    ]);
    expect(log.list({ type: "model.used" }).items).toHaveLength(1);
    expect(log.list({ from: new Date(T0 + 1000).toISOString() }).items).toHaveLength(2);
    expect(log.list({ to: new Date(T0).toISOString() }).items).toHaveLength(1);
    const first = log.list({ limit: 2 });
    expect(first.hasMore).toBe(true);
    const second = log.list({ limit: 2, cursor: first.nextCursor ?? "" });
    expect(second.items).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
    expect(log.list({ order: "desc" }).items[0]?.type).toBe("model.used");
  });

  it("refuses a stray metadata field, a missing one, a bad value and a bad id (fail closed)", () => {
    const { log } = makeRig();
    const bad = (metadata: Record<string, string | number | boolean>) => {
      log.record({ ...runStarted("run_a"), metadata });
    };
    expect(() => {
      bad({ conversationId: "conv_1", note: SECRET });
    }).toThrow(AuditError);
    expect(() => {
      bad({});
    }).toThrow(AuditError);
    expect(() => {
      bad({ conversationId: "not an id" });
    }).toThrow(AuditError);
    expect(() => {
      log.record({ ...runStarted("run_a"), resourceId: "conv_9" });
    }).toThrow(AuditError);
    expect(() => {
      log.record({ ...runStarted("run_a"), type: "bogus" as never });
    }).toThrow(AuditError);
    expect(log.list({}).items).toEqual([]);
  });

  it("rejects the approval summary text: only its length is allowed", () => {
    const { log } = makeRig();
    expect(() => {
      log.record({
        type: "approval.created",
        actor: "system",
        resourceType: "approval",
        resourceId: "apr_1",
        runId: "run_a",
        metadata: {
          toolId: "obsidian.create",
          argumentsHash: HASH,
          summaryLength: 5,
          expiresAt: "2026-03-04T05:16:07.000Z",
          summary: `Create ${SECRET}`,
        },
      });
    }).toThrow(AuditError);
  });

  it("caps metadata and id sizes", () => {
    const { log } = makeRig();
    expect(MAX_AUDIT_METADATA_CHARS).toBe(1024);
    expect(() => {
      log.record({
        ...runStarted("run_a"),
        metadata: { conversationId: `conv_${"a".repeat(70)}` },
      });
    }).toThrow(AuditError);
  });

  it("telemetry never throws and reports the code and type only", () => {
    const { log, failures } = makeRig();
    expect(() => {
      log.recordTelemetry({ ...runStarted("run_a"), metadata: { conversationId: SECRET } });
    }).not.toThrow();
    expect(failures).toEqual(["invalid_event:run.started"]);
    expect(failures.join()).not.toContain(SECRET);
    expect(log.list({}).items).toEqual([]);
  });

  it("prune removes only rows older than the cutoff", () => {
    const { log, advance } = makeRig();
    log.record(runStarted("run_a"));
    advance(10_000);
    log.record(runStarted("run_b"));
    advance(10_000);
    log.record(runStarted("run_c"));
    advance(2 * DAY);
    const removed = log.prune(new Date(T0 + 10_000).toISOString());
    expect(removed).toBe(1);
    expect(log.list({}).items.map((e) => e.resourceId)).toEqual(["run_b", "run_c"]);
    expect(log.prune(new Date(T0 + 10_000).toISOString())).toBe(0);
  });

  it("refuses a cutoff in the future or newer than the minimum age, and removes nothing", () => {
    const { log, advance } = makeRig();
    log.record(runStarted("run_a"));
    advance(DAY / 2);
    expect(() => log.prune(new Date(T0 + 2 * DAY).toISOString())).toThrow(AuditError);
    expect(() => log.prune(new Date(T0 + DAY / 2).toISOString())).toThrow(AuditError);
    expect(log.list({}).items).toHaveLength(1);
  });

  it("pages by seq: skewed or equal timestamps never skip or repeat a row", () => {
    const { log, advance } = makeRig();
    for (const run of ["run_a", "run_b", "run_c", "run_d", "run_e"]) {
      log.record(runStarted(run));
      // Equal timestamps for some, a backwards jump for the last.
      if (run === "run_c") advance(-5000);
      else if (run !== "run_a") advance(0);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = log.list({ limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...page.items.map((event) => event.resourceId));
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
    }
    expect(seen).toEqual(["run_a", "run_b", "run_c", "run_d", "run_e"]);
  });

  it("a cursor whose row was pruned continues after that position", () => {
    const { log, advance } = makeRig();
    log.record(runStarted("run_a"));
    log.record(runStarted("run_b"));
    advance(DAY / 100);
    log.record(runStarted("run_c"));
    advance(DAY / 100);
    log.record(runStarted("run_d"));
    const first = log.list({ limit: 2 });
    advance(3 * DAY);
    // Prune everything up to and including the cursor's row.
    log.prune(new Date(T0 + 1).toISOString());
    expect(log.list({}).items.map((e) => e.resourceId)).toEqual(["run_c", "run_d"]);
    const next = log.list({ limit: 5, cursor: first.nextCursor ?? "" });
    expect(next.items.map((e) => e.resourceId)).toEqual(["run_c", "run_d"]);
  });

  it("an unknown cursor position continues by value in both implementations", () => {
    const { log } = makeRig();
    log.record(runStarted("run_a"));
    log.record(runStarted("run_b"));
    const cursor = Buffer.from(JSON.stringify({ s: 1 })).toString("base64url");
    expect(log.list({ cursor }).items.map((e) => e.resourceId)).toEqual(["run_b"]);
    const far = Buffer.from(JSON.stringify({ s: 999 })).toString("base64url");
    expect(log.list({ cursor: far }).items).toEqual([]);
  });

  it("rejects an invalid query", () => {
    const { log } = makeRig();
    expect(() => log.list({ limit: 201 })).toThrow(AuditError);
    expect(() => log.list({ limit: 0 })).toThrow(AuditError);
    expect(() => log.list({ from: "yesterday" })).toThrow(AuditError);
    expect(() => log.list({ cursor: "garbage!" })).toThrow(AuditError);
  });
});

describe("audit_events table (sqlite)", () => {
  it("refuses UPDATE and removal by raw SQL, and a forged gate cannot be added", () => {
    const rig = sqliteRig();
    rig.log.record(runStarted("run_a"));
    const db = rig.db as SqliteDatabase;
    expect(() => {
      db.exec("UPDATE audit_events SET actor = 'user'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("INSERT INTO audit_retention_gate (id, cutoff) VALUES (2, NULL)");
    }).toThrow();
    expect(() => {
      db.exec("DELETE FROM audit_retention_gate");
    }).toThrow();
    expect(db.prepare("SELECT count(*) AS n FROM audit_events").get()).toEqual({ n: 1 });
  });

  it("leaves the gate closed after a prune, so a later raw DELETE still fails", () => {
    const rig = sqliteRig();
    rig.log.record(runStarted("run_a"));
    rig.advance(2 * DAY);
    rig.log.prune(new Date(T0 + 500).toISOString());
    const db = rig.db as SqliteDatabase;
    expect(db.prepare("SELECT cutoff FROM audit_retention_gate").get()).toEqual({ cutoff: null });
    rig.log.record(runStarted("run_b"));
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
  });

  it("a prune that fails rolls back and leaves the gate closed", () => {
    const rig = sqliteRig();
    rig.log.record(runStarted("run_a"));
    expect(() => rig.log.prune("not a time")).toThrow(AuditError);
    const db = rig.db as SqliteDatabase;
    expect(db.prepare("SELECT cutoff FROM audit_retention_gate").get()).toEqual({ cutoff: null });
    expect(db.prepare("SELECT count(*) AS n FROM audit_events").get()).toEqual({ n: 1 });
  });

  it("keeps sequence numbers increasing after a prune (never reused)", () => {
    const rig = sqliteRig();
    rig.log.record(runStarted("run_a"));
    rig.advance(2 * DAY);
    rig.log.prune(new Date(T0 + 500).toISOString());
    rig.log.record(runStarted("run_b"));
    expect(rig.log.list({}).items[0]?.seq).toBe(2);
  });

  it("refuses REPLACE by id, by seq and REPLACE INTO, but accepts a new row", () => {
    const rig = sqliteRig();
    rig.log.record(runStarted("run_a"));
    const db = rig.db as SqliteDatabase;
    const row = (id: string, seq: number | null) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO audit_events
             (seq, id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
           VALUES (?, ?, '2026-03-04T05:06:07.000Z', 'user', 'run.started', 'run', 'run_x', '{}')`,
        )
        .run(seq, id);
    expect(() => row("aud_000001", null)).toThrow(/append-only/);
    expect(() => row("aud_other", 1)).toThrow(/append-only/);
    expect(() => {
      db.exec(
        `REPLACE INTO audit_events (seq, id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES (1, 'aud_zzz', '2026-03-04T05:06:07.000Z', 'user', 'run.started', 'run', 'run_x', '{}')`,
      );
    }).toThrow(/append-only/);
    expect(() => row("aud_new", null)).not.toThrow();
    expect(db.prepare("SELECT count(*) AS n FROM audit_events").get()).toEqual({ n: 2 });
    expect(rig.log.list({}).items[0]?.type).toBe("run.started");
  });

  it("refuses a gate cutoff in the future even from raw SQL", () => {
    const db = sqliteRig().db as SqliteDatabase;
    expect(() => {
      db.exec("UPDATE audit_retention_gate SET cutoff = '2999-01-01T00:00:00.000Z'");
    }).toThrow(/future/);
  });

  it("returns the readable rows and flags a corrupt one by seq only", () => {
    const rig = sqliteRig();
    rig.log.record(runStarted("run_a"));
    rig.log.record(runStarted("run_b"));
    const db = rig.db as SqliteDatabase;
    // Corrupt the stored text without touching a trigger: a view of garbage via a direct write is
    // blocked by UPDATE, so insert a row that passes the CHECKs but fails the application schema.
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_bad', '2026-03-04T05:06:07.000Z', 'user', 'run.started', 'run', 'run_bad', '{"a":[1]}')`,
    );
    const page = rig.log.list({});
    expect(page.items.map((e) => e.resourceId)).toEqual(["run_a", "run_b"]);
    expect(page.unreadable).toEqual([3]);
  });

  it("the SQL CHECK lists equal the domain lists", () => {
    const sql = readFileSync(
      join(DEFAULT_MIGRATIONS_DIR, "0018_integration_settings.sql"),
      "utf8",
    ).replace(/--.*$/gm, "");
    const listAfter = (column: string): string[] => {
      const start = sql.indexOf(`${column} IN (`);
      const end = sql.indexOf(")", start);
      return [...sql.slice(start, end).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1] ?? "");
    };
    expect(listAfter("actor")).toEqual([...AUDIT_ACTORS]);
    expect(listAfter("event_type")).toEqual([...AUDIT_EVENT_TYPES]);
    expect(listAfter("resource_type")).toEqual([...AUDIT_RESOURCE_TYPES]);
  });

  it("the table refuses an unknown type and oversized metadata even from raw SQL", () => {
    const db = sqliteRig().db as SqliteDatabase;
    const insert = (type: string, metadata: string) =>
      db
        .prepare(
          `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
           VALUES ('aud_x1', '2026-03-04T05:06:07.000Z', 'user', ?, 'run', 'run_1', ?)`,
        )
        .run(type, metadata);
    expect(() => insert("made.up", "{}")).toThrow();
    expect(() => insert("run.started", JSON.stringify({ a: "x".repeat(1100) }))).toThrow();
    expect(() => insert("run.started", "[]")).toThrow();
    expect(() => insert("run.started", "{}")).not.toThrow();
  });
});
