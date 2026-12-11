import { describe, expect, it } from "vitest";
import { AuditError, validateNewAuditEvent } from "./audit.js";

function event(type: string, resourceType: string, resourceId: string, metadata: object) {
  return validateNewAuditEvent({
    type,
    actor: "user",
    resourceType,
    resourceId,
    metadata,
  } as never);
}

describe("job and schedule audit events (strict schema)", () => {
  it("accepts ids and closed values", () => {
    expect(event("job.cancelled", "job", "job_ABC", { outcome: "cancel_requested" })).toBeDefined();
    expect(event("job.retried", "job", "job_ABC", {})).toBeDefined();
    expect(event("job.retried", "job", "job_ABC", { errorCode: "handler_failed" })).toBeDefined();
    expect(event("schedule.paused", "schedule", "sch_ABC", { scheduleKind: "cron" })).toBeDefined();
    expect(
      event("schedule.resumed", "schedule", "sch_ABC", {
        scheduleKind: "once",
        previousPauseReason: "dead_letters",
      }),
    ).toBeDefined();
  });

  it("refuses free text, unknown keys, a wrong resource prefix and a message", () => {
    for (const bad of [
      () => event("job.cancelled", "job", "job_ABC", { outcome: "because I said so" }),
      () => event("job.cancelled", "job", "job_ABC", { outcome: "cancelled", note: "x" }),
      () => event("job.retried", "job", "job_ABC", { errorMessage: "boom with secret" }),
      () => event("job.retried", "job", "job_ABC", { errorCode: "Has Spaces!" }),
      () => event("job.retried", "job", "sch_ABC", {}),
      () => event("schedule.paused", "schedule", "job_ABC", { scheduleKind: "cron" }),
      () =>
        event("schedule.paused", "schedule", "sch_ABC", { scheduleKind: "cron", message: "hi" }),
      () => event("schedule.resumed", "schedule", "sch_ABC", { scheduleKind: "weekly" }),
    ]) {
      expect(bad).toThrow(AuditError);
    }
  });
});
