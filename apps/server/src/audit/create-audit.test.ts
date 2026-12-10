import { migrateDatabase, openDatabase } from "@anton/database";
import type { Clock } from "@anton/domain";
import { describe, expect, it } from "vitest";
import type { Logger } from "../logging/logger.js";
import { AUDIT_FAILURE_LOG_INTERVAL_MS, createAudit } from "./create-audit.js";

describe("audit failure logging", () => {
  it("logs the first failure, then at most one line a minute with a counter", () => {
    const database = openDatabase({ path: ":memory:" });
    migrateDatabase(database);
    let now = Date.parse("2026-12-10T00:00:00.000Z");
    const clock: Clock = { now: () => new Date(now) };
    const lines: Record<string, unknown>[] = [];
    const logger = {
      error: (fields: Record<string, unknown>) => lines.push(fields),
      info: () => undefined,
      warn: () => undefined,
      debug: () => undefined,
    } as unknown as Logger;
    let n = 0;
    const audit = createAudit({
      database,
      clock,
      ids: { next: (prefix) => `${prefix}_${String(++n).padStart(6, "0")}` },
      logger,
    });
    const bad = {
      type: "run.started",
      actor: "user",
      resourceType: "run",
      resourceId: "run_a",
      metadata: { conversationId: "no" },
    } as const;
    for (let i = 0; i < 5; i += 1) audit.recordTelemetry(bad);
    expect(lines).toHaveLength(1);
    now += AUDIT_FAILURE_LOG_INTERVAL_MS;
    audit.recordTelemetry(bad);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ suppressed: 4, code: "invalid_event" });
    database.close();
  });
});
