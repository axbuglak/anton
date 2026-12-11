import {
  jobDetailDtoSchema,
  jobListSchema,
  scheduleListSchema,
  jobActionResponseSchema,
  scheduleActionResponseSchema,
} from "@anton/shared";
import type { SqliteDatabase } from "@anton/database";
import { AuditError } from "@anton/domain";
import type { AuditSink } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import { taskRigFor } from "./task-rig.test-support.js";
import type { TaskRig } from "./task-rig.test-support.js";

const start = useApiHarness();
const CANARY = "CANARY-payload-secret-7f3a";
const MESSAGE_CANARY = "CANARY-reminder-text-91bc";
const KEY_CANARY = "CANARY-idem-key-55aa";

function rigHolder(options: Parameters<typeof taskRigFor>[1] = {}) {
  const holder: { rig?: TaskRig } = {};
  const tasks = (database: SqliteDatabase) => {
    holder.rig = taskRigFor(database, options);
    return holder.rig.deps;
  };
  return { holder, tasks };
}

let keyCounter = 0;

function failJob(rig: TaskRig, options: { replaySafe: boolean; code?: string }): string {
  const { queue } = rig.deps;
  const { job } = queue.enqueue({
    type: "demo.work",
    payload: { secret: CANARY },
    idempotencyKey: `${KEY_CANARY}-${String((keyCounter += 1))}`,
    maxAttempts: 1,
    replaySafe: options.replaySafe,
  });
  const claim = queue.claimNext("w1", 60_000);
  if (claim === undefined) throw new Error("no claim");
  queue.fail(claim, options.code ?? "handler_failed");
  return job.id;
}

describe("job routes", () => {
  it("lists and details strict DTOs and never leaks the payload, key or messages (canary)", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const failed = failJob(rig, { replaySafe: true });
    rig.deps.queue.enqueue({ type: "demo.other", payload: { note: CANARY } });
    rig.deps.schedules.create({
      when: { kind: "interval", everyMinutes: 30 },
      message: `${MESSAGE_CANARY} and a long tail ${"x".repeat(200)}`,
      timezone: "UTC",
      catchUp: "skip",
    });

    const list = await harness.json("GET", "/api/v1/jobs");
    const detail = await harness.json("GET", `/api/v1/jobs/${failed}`);
    const schedules = await harness.json("GET", "/api/v1/schedules");
    expect(jobListSchema.parse(list.body).items).toHaveLength(2);
    expect(jobDetailDtoSchema.parse(detail.body).attempts).toHaveLength(1);
    const schedule = scheduleListSchema.parse(schedules.body).items[0];
    expect(schedule?.messagePreview.length).toBeLessThanOrEqual(81);
    expect(schedule?.summary).toBe("Every 30 minutes");

    for (const response of [list, detail]) {
      expect(response.text).not.toContain(CANARY);
      expect(response.text).not.toContain(KEY_CANARY);
      expect(response.text).not.toContain("payload");
      expect(response.text).not.toContain("idempotency");
    }
    // The reminder text appears only as the capped preview.
    expect(schedules.text).not.toContain("x".repeat(100));
    // Actions answer with DTOs too.
    const retry = await harness.json("POST", `/api/v1/jobs/${failed}/retry`, {});
    expect(retry.text).not.toContain(CANARY);
    expect(retry.text).not.toContain(KEY_CANARY);
  });

  it("filters by status and type and pages with a keyset", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    for (let index = 0; index < 5; index += 1) {
      rig.deps.queue.enqueue({ type: index % 2 === 0 ? "demo.a" : "demo.b", payload: {} });
    }
    const first = jobListSchema.parse(
      (await harness.json("GET", "/api/v1/jobs?limit=2&status=queued,scheduled")).body,
    );
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const second = jobListSchema.parse(
      (await harness.json("GET", `/api/v1/jobs?limit=2&before=${String(first.nextBefore)}`)).body,
    );
    expect(second.items).toHaveLength(2);
    expect(second.items[0]?.id).not.toBe(first.items[1]?.id);
    const typed = jobListSchema.parse((await harness.json("GET", "/api/v1/jobs?type=demo.b")).body);
    expect(typed.items.map((item) => item.type)).toEqual(["demo.b", "demo.b"]);
    const none = jobListSchema.parse(
      (await harness.json("GET", "/api/v1/jobs?status=failed")).body,
    );
    expect(none.items).toEqual([]);
  });

  it("validates inputs: bad status, limit, cursor, ids, unknown query keys and bodies", async () => {
    const { tasks } = rigHolder();
    const harness = await start({ tasks });
    for (const url of [
      "/api/v1/jobs?status=bogus",
      "/api/v1/jobs?limit=0",
      "/api/v1/jobs?limit=101",
      "/api/v1/jobs?before=nope",
      "/api/v1/jobs?extra=1",
      "/api/v1/jobs/not-an-id",
      "/api/v1/schedules/not-an-id",
    ]) {
      expectApiError(await harness.json("GET", url), 400, "validation_failed");
    }
    expectApiError(
      await harness.json("POST", "/api/v1/jobs/job_ABC/cancel", { extra: true }),
      400,
      "validation_failed",
    );
    expectApiError(await harness.json("GET", "/api/v1/jobs/job_ABC"), 404, "job_not_found");
    expectApiError(
      await harness.json("POST", "/api/v1/jobs/job_ABC/cancel", {}),
      404,
      "job_not_found",
    );
    expectApiError(
      await harness.json("GET", "/api/v1/schedules/sch_ABC"),
      404,
      "schedule_not_found",
    );
  });

  it("cancels a queued job with an audit row, and refuses a finished one with a closed code", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const { job } = rig.deps.queue.enqueue({ type: "demo.a", payload: { n: CANARY } });
    const response = await harness.json("POST", `/api/v1/jobs/${job.id}/cancel`, {});
    expect(jobActionResponseSchema.parse(response.body)).toMatchObject({
      outcome: "cancelled",
      job: { status: "cancelled" },
    });
    expectApiError(
      await harness.json("POST", `/api/v1/jobs/${job.id}/cancel`, {}),
      409,
      "job_already_final",
    );
    const events = rig.audit.list({ type: "job.cancelled" }).items;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: "user",
      resourceType: "job",
      resourceId: job.id,
      metadata: { outcome: "cancelled" },
    });
    expect(JSON.stringify(events)).not.toContain(CANARY);
  });

  it("flags a running job for cancel (cancel_requested)", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    rig.deps.queue.enqueue({ type: "demo.a", payload: {} });
    rig.deps.queue.claimNext("w1", 60_000);
    const id =
      jobListSchema.parse((await harness.json("GET", "/api/v1/jobs")).body).items[0]?.id ?? "";
    const response = await harness.json("POST", `/api/v1/jobs/${id}/cancel`, {});
    expect(jobActionResponseSchema.parse(response.body)).toMatchObject({
      outcome: "cancel_requested",
      job: { status: "running", cancelRequested: true },
    });
  });

  it("a repeated cancel of a running job writes one audit row; an awaiting_approval job is refused", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const { job } = rig.deps.queue.enqueue({ type: "demo.a", payload: {} });
    const claim = rig.deps.queue.claimNext("w1", 60_000);
    for (let index = 0; index < 2; index += 1) {
      const response = await harness.json("POST", `/api/v1/jobs/${job.id}/cancel`, {});
      expect(jobActionResponseSchema.parse(response.body).outcome).toBe("cancel_requested");
    }
    expect(rig.audit.list({ type: "job.cancelled" }).items).toHaveLength(1);
    if (claim !== undefined) rig.deps.queue.finishCancelled(claim);
    const other = rig.deps.queue.enqueue({ type: "demo.b", payload: {} }).job;
    const second = rig.deps.queue.claimNext("w1", 60_000);
    if (second === undefined) throw new Error("no claim");
    rig.deps.queue.awaitApproval(second, "apr_X1");
    expectApiError(
      await harness.json("POST", `/api/v1/jobs/${other.id}/cancel`, {}),
      409,
      "job_not_cancellable",
    );
    expect(rig.deps.queue.get(other.id)?.status).toBe("awaiting_approval");
  });

  it("retry: a replay-safe failure is requeued and audited; refusals use closed codes", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const safe = failJob(rig, { replaySafe: true });
    const unsafe = failJob(rig, { replaySafe: false });
    const rejected = failJob(rig, { replaySafe: true, code: "approval_rejected" });
    const queued = rig.deps.queue.enqueue({ type: "demo.a", payload: {} }).job.id;

    const ok = await harness.json("POST", `/api/v1/jobs/${safe}/retry`, {});
    expect(jobActionResponseSchema.parse(ok.body)).toMatchObject({
      outcome: "retried",
      job: { status: "queued", retryable: false },
    });
    expectApiError(
      await harness.json("POST", `/api/v1/jobs/${unsafe}/retry`, {}),
      409,
      "job_not_retryable",
    );
    expectApiError(
      await harness.json("POST", `/api/v1/jobs/${rejected}/retry`, {}),
      409,
      "job_not_retryable",
    );
    expectApiError(
      await harness.json("POST", `/api/v1/jobs/${queued}/retry`, {}),
      409,
      "job_not_failed",
    );
    expectApiError(
      await harness.json("POST", "/api/v1/jobs/job_ABC/retry", {}),
      404,
      "job_not_found",
    );
    const events = rig.audit.list({ type: "job.retried" }).items;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      resourceId: safe,
      metadata: { errorCode: "handler_failed" },
    });
    // The failed jobs show retryable only when Retry would be accepted.
    const detail = jobDetailDtoSchema.parse(
      (await harness.json("GET", `/api/v1/jobs/${unsafe}`)).body,
    );
    expect(detail.job).toMatchObject({ retryable: false, notificationLink: "/tasks" });
  });

  it("retry is bounded: the sixth manual retry is refused with job_retry_limit", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const id = failJob(rig, { replaySafe: true });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await harness.json("POST", `/api/v1/jobs/${id}/retry`, {})).status).toBe(200);
      const claim = rig.deps.queue.claimNext("w1", 60_000);
      if (claim === undefined) throw new Error("no claim");
      rig.deps.queue.fail(claim, "handler_failed");
    }
    expectApiError(
      await harness.json("POST", `/api/v1/jobs/${id}/retry`, {}),
      409,
      "job_retry_limit",
    );
  });

  it("an audit failure rolls the cancel and the retry back (fail closed)", async () => {
    const failing = (audit: AuditSink): AuditSink => ({
      record: () => {
        throw new AuditError("write_failed");
      },
      recordTelemetry: (event) => {
        audit.recordTelemetry(event);
      },
    });
    const { holder, tasks } = rigHolder({ wrapAudit: failing });
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const failed = failJob(rig, { replaySafe: true });
    const { job } = rig.deps.queue.enqueue({ type: "demo.a", payload: {} });
    expect((await harness.json("POST", `/api/v1/jobs/${job.id}/cancel`, {})).status).toBe(500);
    expect((await harness.json("POST", `/api/v1/jobs/${failed}/retry`, {})).status).toBe(500);
    expect(rig.deps.queue.get(job.id)?.status).toBe("queued");
    expect(rig.deps.queue.get(failed)?.status).toBe("failed");
    expect(rig.audit.list({}).items).toEqual([]);
  });
});

describe("schedule routes", () => {
  const create = (rig: TaskRig) =>
    rig.deps.schedules.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "drink water",
      timezone: "UTC",
      catchUp: "skip",
    });

  it("pauses and resumes with audit rows, and a repeat is unchanged without a new audit row", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const schedule = create(rig);
    const paused = await harness.json("POST", `/api/v1/schedules/${schedule.id}/pause`, {});
    expect(scheduleActionResponseSchema.parse(paused.body)).toMatchObject({
      outcome: "paused",
      schedule: { enabled: false, pauseReason: "user" },
    });
    const again = await harness.json("POST", `/api/v1/schedules/${schedule.id}/pause`, {});
    expect(scheduleActionResponseSchema.parse(again.body).outcome).toBe("unchanged");
    const resumed = await harness.json("POST", `/api/v1/schedules/${schedule.id}/resume`, {});
    expect(scheduleActionResponseSchema.parse(resumed.body)).toMatchObject({
      outcome: "resumed",
      schedule: { enabled: true, pauseReason: null, deadLetterCount: 0 },
    });
    expect(rig.audit.list({ type: "schedule.paused" }).items).toHaveLength(1);
    const resumedEvents = rig.audit.list({ type: "schedule.resumed" }).items;
    expect(resumedEvents).toHaveLength(1);
    expect(resumedEvents[0]?.metadata).toEqual({
      scheduleKind: "interval",
      previousPauseReason: "user",
    });
  });

  it("resume after dead letters clears the counter, and the active cap refuses with a closed code", async () => {
    const { holder, tasks } = rigHolder();
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const schedule = create(rig);
    for (let index = 0; index < 3; index += 1) rig.deps.schedules.recordDeadLetter(schedule.id);
    const before = scheduleListSchema.parse((await harness.json("GET", "/api/v1/schedules")).body);
    expect(before.items[0]).toMatchObject({
      enabled: false,
      pauseReason: "dead_letters",
      deadLetterCount: 3,
    });
    const resumed = await harness.json("POST", `/api/v1/schedules/${schedule.id}/resume`, {});
    expect(scheduleActionResponseSchema.parse(resumed.body).schedule.deadLetterCount).toBe(0);

    // At the cap, resuming a paused one is refused.
    const paused = create(rig);
    rig.deps.schedules.pause(paused.id);
    for (let index = 0; index < 49; index += 1) create(rig);
    expectApiError(
      await harness.json("POST", `/api/v1/schedules/${paused.id}/resume`, {}),
      409,
      "schedule_limit_reached",
    );
    expect(rig.deps.schedules.list().find((s) => s.id === paused.id)?.enabled).toBe(false);
  });

  it("an audit failure rolls a pause back; a missing schedule is 404", async () => {
    const failing = (audit: AuditSink): AuditSink => ({
      record: () => {
        throw new AuditError("write_failed");
      },
      recordTelemetry: (event) => {
        audit.recordTelemetry(event);
      },
    });
    const { holder, tasks } = rigHolder({ wrapAudit: failing });
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const schedule = create(rig);
    expect((await harness.json("POST", `/api/v1/schedules/${schedule.id}/pause`, {})).status).toBe(
      500,
    );
    expect(rig.deps.schedules.list()[0]?.enabled).toBe(true);
    expectApiError(
      await harness.json("POST", "/api/v1/schedules/sch_ABC/pause", {}),
      404,
      "schedule_not_found",
    );
  });

  it("an audit failure rolls a resume back", async () => {
    let failNext = false;
    const failing = (audit: AuditSink): AuditSink => ({
      record: (event) => {
        if (failNext) throw new AuditError("write_failed");
        audit.record(event);
      },
      recordTelemetry: (event) => {
        audit.recordTelemetry(event);
      },
    });
    const { holder, tasks } = rigHolder({ wrapAudit: failing });
    const harness = await start({ tasks });
    const rig = holder.rig as TaskRig;
    const schedule = create(rig);
    expect((await harness.json("POST", `/api/v1/schedules/${schedule.id}/pause`, {})).status).toBe(
      200,
    );
    failNext = true;
    expect((await harness.json("POST", `/api/v1/schedules/${schedule.id}/resume`, {})).status).toBe(
      500,
    );
    expect(rig.deps.schedules.list()[0]).toMatchObject({ enabled: false, pauseReason: "user" });
    expect(rig.audit.list({ type: "schedule.resumed" }).items).toEqual([]);
  });

  it("there is no route that creates or edits a job or a schedule", async () => {
    const { tasks } = rigHolder();
    const harness = await start({ tasks });
    for (const [method, url] of [
      ["POST", "/api/v1/jobs"],
      ["POST", "/api/v1/schedules"],
      ["PATCH", "/api/v1/schedules/sch_ABC"],
      ["PUT", "/api/v1/jobs/job_ABC"],
      ["DELETE", "/api/v1/jobs/job_ABC"],
    ] as const) {
      const response = await harness.json(method, url, {});
      expect([404, 405], `${method} ${url}`).toContain(response.status);
    }
  });
});
