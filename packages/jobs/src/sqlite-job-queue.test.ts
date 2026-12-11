import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteJobQueue } from "./index.js";
import { JOB_STATUSES, JobError, JobIdempotencyConflictError, MAX_APPROVAL_PAUSES } from "./job.js";
import { createTestClock, createTestIds, openTestQueue } from "./testing/test-support.js";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";

const opened: SqliteDatabase[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const clock = createTestClock();
  const rig = openTestQueue(":memory:", clock);
  opened.push(rig.db);
  return { ...rig, clock };
}

describe("enqueue", () => {
  it("stores a queued job with a payload hash and no attempts", () => {
    const { queue } = setup();
    const { job, created } = queue.enqueue({ type: "demo", payload: { a: 1 } });
    expect(created).toBe(true);
    expect(job).toMatchObject({ status: "queued", attempts: 0, replaySafe: false });
    expect(job.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(job.id).toMatch(/^job_/);
  });

  it("is scheduled when due in the future, and not claimable until then", () => {
    const { queue, clock } = setup();
    const at = new Date(clock.now().getTime() + 60_000);
    const { job } = queue.enqueue({ type: "demo", payload: null, scheduledAt: at });
    expect(job.status).toBe("scheduled");
    expect(queue.claimNext("w1", 1000)).toBeUndefined();
    clock.advance(60_000);
    expect(queue.claimNext("w1", 1000)?.job.id).toBe(job.id);
  });

  it("returns the existing job for the same type and idempotency key", () => {
    const { queue } = setup();
    const first = queue.enqueue({ type: "demo", payload: 1, idempotencyKey: "k" });
    const second = queue.enqueue({ type: "demo", payload: 1, idempotencyKey: "k" });
    expect(second.created).toBe(false);
    expect(second.job.id).toBe(first.job.id);
    expect(queue.enqueue({ type: "other", payload: 1, idempotencyKey: "k" }).created).toBe(true);
  });

  it("rejects bad input with a typed error", () => {
    const { queue } = setup();
    expect(() => queue.enqueue({ type: "Bad Type", payload: 1 })).toThrow(JobError);
    expect(() => queue.enqueue({ type: "demo", payload: 1, maxAttempts: 0 })).toThrow(JobError);
    expect(() => queue.enqueue({ type: "demo", payload: "x".repeat(20_000) })).toThrow(
      expect.objectContaining({ code: "payload_too_large" }) as Error,
    );
  });
});

describe("claim", () => {
  it("takes the oldest due job once and records the attempt", () => {
    const { queue } = setup();
    const a = queue.enqueue({ type: "demo", payload: 1 }).job;
    queue.enqueue({ type: "demo", payload: 2 });
    const claim = queue.claimNext("w1", 1000);
    expect(claim?.job.id).toBe(a.id);
    expect(claim?.job.status).toBe("running");
    expect(claim?.job.attempts).toBe(1);
    expect(queue.listAttempts(a.id)).toMatchObject([
      { attemptNumber: 1, workerId: "w1", outcome: "running" },
    ]);
  });

  it("lets exactly one of two workers on separate connections win", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-jobs-"));
    dirs.push(dir);
    const path = join(dir, "t.db");
    const clock = createTestClock();
    const ids = createTestIds();
    const first = openDatabase({ path });
    migrateDatabase(first);
    const second = openDatabase({ path });
    opened.push(first, second);
    const q1 = createSqliteJobQueue(first, { clock, ids });
    const q2 = createSqliteJobQueue(second, { clock, ids: createTestIds() });
    q1.enqueue({ type: "demo", payload: 1 });
    const claims = [q1.claimNext("w1", 1000), q2.claimNext("w2", 1000)];
    expect(claims.filter((c) => c !== undefined)).toHaveLength(1);
  });

  it("rejects a bad worker id or lease", () => {
    const { queue } = setup();
    expect(() => queue.claimNext("", 1000)).toThrow(JobError);
    expect(() => queue.claimNext("w", 0)).toThrow(JobError);
  });
});

describe("finish", () => {
  it("complete closes the attempt and is final", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    expect(queue.complete(claim)).toBe(true);
    expect(queue.get(job.id)).toMatchObject({ status: "succeeded", leaseOwner: null });
    expect(queue.get(job.id)?.finishedAt).not.toBeNull();
    expect(queue.listAttempts(job.id)[0]).toMatchObject({ outcome: "succeeded" });
    expect(queue.complete(claim)).toBe(false);
  });

  it("fail without retry ends failed with a closed code", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    expect(queue.fail(claim, "boom")).toBe(true);
    expect(queue.get(job.id)).toMatchObject({ status: "failed", lastErrorCode: "boom" });
    expect(() => queue.fail(claim, "Has Spaces")).toThrow(JobError);
  });

  it("fail with retry requeues only a replay safe job with attempts left", () => {
    const { queue } = setup();
    const safe = queue.enqueue({ type: "demo", payload: 1, replaySafe: true, maxAttempts: 2 }).job;
    let claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.fail(claim, "boom", { retry: true });
    expect(queue.get(safe.id)?.status).toBe("queued");
    claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    expect(claim.job.attempts).toBe(2);
    queue.fail(claim, "boom", { retry: true });
    expect(queue.get(safe.id)?.status).toBe("failed");
    expect(queue.listAttempts(safe.id).map((a) => a.attemptNumber)).toEqual([1, 2]);

    const unsafe = queue.enqueue({ type: "demo", payload: 1 }).job;
    const c2 = queue.claimNext("w1", 1000);
    if (c2 === undefined) throw new Error("no claim");
    queue.fail(c2, "boom", { retry: true });
    expect(queue.get(unsafe.id)?.status).toBe("failed");
  });

  it("a stale claim cannot finish a job that recovery gave to a new attempt", () => {
    const { queue, clock } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    const stale = queue.claimNext("w1", 1000);
    if (stale === undefined) throw new Error("no claim");
    clock.advance(2000);
    expect(queue.recoverExpired().requeued).toEqual([job.id]);
    const fresh = queue.claimNext("w1", 1000);
    expect(fresh?.attemptId).not.toBe(stale.attemptId);
    expect(queue.heartbeat(stale, 1000)).toBe(false);
    expect(queue.complete(stale)).toBe(false);
    expect(queue.get(job.id)?.status).toBe("running");
  });
});

describe("heartbeat and recovery", () => {
  it("heartbeat extends the lease so recovery leaves the job alone", () => {
    const { queue, clock } = setup();
    queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    clock.advance(900);
    expect(queue.heartbeat(claim, 1000)).toBe(true);
    clock.advance(900);
    expect(queue.recoverExpired()).toEqual({ requeued: [], failed: [], cancelled: [] });
  });

  it("requeues an expired replay safe job and records the cut short attempt", () => {
    const { queue, clock } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    queue.claimNext("w1", 1000);
    clock.advance(1001);
    expect(queue.recoverExpired().requeued).toEqual([job.id]);
    expect(queue.get(job.id)).toMatchObject({ status: "queued", attempts: 1 });
    expect(queue.listAttempts(job.id)[0]).toMatchObject({
      outcome: "lease_expired",
      errorCode: "lease_expired",
    });
  });

  it("never replays a job that is not replay safe", () => {
    const { queue, clock } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    queue.claimNext("w1", 1000);
    clock.advance(1001);
    expect(queue.recoverExpired().failed).toEqual([job.id]);
    expect(queue.get(job.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "interrupted_not_replayed",
    });
  });

  it("fails a replay safe job whose attempts are used up", () => {
    const { queue, clock } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1, replaySafe: true, maxAttempts: 1 });
    queue.claimNext("w1", 1000);
    clock.advance(1001);
    expect(queue.recoverExpired().failed).toEqual([job.id]);
  });

  it("ignoreLease recovers a running job whose lease has not expired (boot)", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    queue.claimNext("w1", 60_000);
    expect(queue.recoverExpired().requeued).toEqual([]);
    expect(queue.recoverExpired({ ignoreLease: true }).requeued).toEqual([job.id]);
  });
});

describe("cancel", () => {
  it("cancels a queued job at once", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    expect(queue.cancel(job.id)).toBe("cancelled");
    expect(queue.get(job.id)?.status).toBe("cancelled");
    expect(queue.claimNext("w1", 1000)).toBeUndefined();
    expect(queue.cancel(job.id)).toBe("already_final");
    expect(queue.cancel("job_missing")).toBe("not_found");
  });

  it("flags a running job, and finishCancelled ends it", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    expect(queue.cancel(job.id)).toBe("cancel_requested");
    expect(queue.isCancelRequested(job.id)).toBe(true);
    expect(queue.finishCancelled(claim)).toBe(true);
    expect(queue.get(job.id)?.status).toBe("cancelled");
    expect(queue.listAttempts(job.id)[0]?.outcome).toBe("cancelled");
  });

  it("a crash while a cancel was requested ends cancelled, not requeued", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    queue.claimNext("w1", 1000);
    queue.cancel(job.id);
    expect(queue.recoverExpired({ ignoreLease: true }).cancelled).toEqual([job.id]);
  });
});

describe("approval pause", () => {
  it("refuses to cancel an awaiting_approval job unless the caller opts in; a repeated running cancel runs the hook once", () => {
    const { queue } = setup();
    const a = queue.enqueue({ type: "demo", payload: 1, maxAttempts: 1 }).job;
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.awaitApproval(claim, "apr_X1");
    expect(queue.cancel(a.id)).toBe("awaiting_approval");
    expect(queue.get(a.id)?.status).toBe("awaiting_approval");
    expect(queue.cancel(a.id, undefined, { allowAwaitingApproval: true })).toBe("cancelled");

    queue.enqueue({ type: "demo", payload: 2 });
    const running = queue.claimNext("w1", 1000);
    if (running === undefined) throw new Error("no claim");
    const hook = vi.fn();
    expect(queue.cancel(running.job.id, hook)).toBe("cancel_requested");
    expect(queue.cancel(running.job.id, hook)).toBe("cancel_requested");
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("pauses without using an attempt and resumes or fails by the decision", () => {
    const { queue } = setup();
    const a = queue.enqueue({ type: "demo", payload: 1, maxAttempts: 1 }).job;
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    expect(queue.awaitApproval(claim, "apr_X1")).toBe(true);
    expect(queue.get(a.id)).toMatchObject({
      status: "awaiting_approval",
      approvalId: "apr_X1",
      attempts: 0,
    });
    expect(queue.claimNext("w1", 1000)).toBeUndefined();
    expect(queue.resolveApproval(a.id, "apr_X1", true)).toBe(true);
    expect(queue.claimNext("w1", 1000)?.job.id).toBe(a.id);

    const b = queue.enqueue({ type: "demo", payload: 1 }).job;
    const c2 = queue.claimNext("w1", 1000);
    if (c2 === undefined) throw new Error("no claim");
    queue.awaitApproval(c2, "apr_X2");
    expect(queue.resolveApproval(b.id, "apr_X2", false)).toBe(true);
    expect(queue.get(b.id)).toMatchObject({ status: "failed", lastErrorCode: "approval_rejected" });
    expect(queue.resolveApproval(b.id, "apr_X2", true)).toBe(false);
  });

  it("an awaiting job can be cancelled by a caller that opts in", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.awaitApproval(claim, "apr_X1");
    expect(queue.cancel(job.id, undefined, { allowAwaitingApproval: true })).toBe("cancelled");
  });
});

describe("review fixes", () => {
  const adv = (clock: unknown, ms: number): void => {
    (clock as ReturnType<typeof createTestClock>).advance(ms);
  };

  it("resolveApproval refuses a different approval id", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.awaitApproval(claim, "apr_A");
    expect(queue.resolveApproval(job.id, "apr_B", true)).toBe(false);
    expect(queue.get(job.id)?.status).toBe("awaiting_approval");
  });

  it("fails a job that pauses for approval too many times", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    for (let i = 0; i < MAX_APPROVAL_PAUSES; i += 1) {
      const claim = queue.claimNext("w1", 1000);
      if (claim === undefined) throw new Error("no claim");
      expect(queue.awaitApproval(claim, "apr_A")).toBe(true);
      queue.resolveApproval(job.id, "apr_A", true);
    }
    const last = queue.claimNext("w1", 1000);
    if (last === undefined) throw new Error("no claim");
    queue.awaitApproval(last, "apr_A");
    expect(queue.get(job.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "too_many_approval_pauses",
    });
  });

  it("a cancel requested before the pause cancels the job instead of pausing", () => {
    const { queue } = setup();
    const { job } = queue.enqueue({ type: "demo", payload: 1 });
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.cancel(job.id);
    expect(queue.awaitApproval(claim, "apr_A")).toBe(true);
    expect(queue.get(job.id)?.status).toBe("cancelled");
    expect(queue.resolveApproval(job.id, "apr_A", true)).toBe(false);
  });

  it("same key with another payload is a typed conflict", () => {
    const { queue } = setup();
    queue.enqueue({ type: "demo", payload: 1, idempotencyKey: "k" });
    expect(() => queue.enqueue({ type: "demo", payload: 2, idempotencyKey: "k" })).toThrow(
      JobIdempotencyConflictError,
    );
  });

  it("pruneFinished deletes old final jobs with their attempts only", () => {
    const { queue, db, clock } = setup();
    const old = queue.enqueue({ type: "demo", payload: 1 }).job;
    const claim = queue.claimNext("w1", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.complete(claim);
    const open = queue.enqueue({ type: "demo", payload: 2 }).job;
    adv(clock, 10_000);
    expect(queue.pruneFinished(new Date(clock.now().getTime() - 5000))).toBe(1);
    expect(queue.get(old.id)).toBeUndefined();
    expect(queue.get(open.id)?.status).toBe("queued");
    expect(db.prepare("SELECT COUNT(*) AS n FROM job_attempts").get()?.["n"]).toBe(0);
  });

  it("recovery uses the partial index for the lease query", () => {
    const { db } = setup();
    const plan = JSON.stringify(
      db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE status = 'running' AND lease_until <= ? ORDER BY id",
        )
        .all("x"),
    );
    expect(plan).toMatch(/USING (COVERING )?INDEX/);
  });
});

describe("schema", () => {
  it("keeps the SQL status list equal to the domain list", () => {
    const { db } = setup();
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'jobs'").get();
    const sql = String(row?.["sql"]);
    for (const status of JOB_STATUSES) expect(sql).toContain(`'${status}'`);
  });

  it("refuses an incoherent row", () => {
    const { db } = setup();
    expect(() =>
      db
        .prepare(
          `INSERT INTO jobs (id, type, payload, payload_hash, status, scheduled_at, max_attempts,
             replay_safe, created_at, updated_at)
           VALUES ('job_1', 'demo', '1', ?, 'running', '2026-01-01T00:00:00.000Z', 1, 0,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run("a".repeat(64)),
    ).toThrow();
  });

  it("persists across reopening the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-jobs-"));
    dirs.push(dir);
    const path = join(dir, "t.db");
    const first = openTestQueue(path);
    const { job } = first.queue.enqueue({ type: "demo", payload: { keep: true } });
    first.db.close();
    const second = openTestQueue(path);
    opened.push(second.db);
    expect(second.queue.get(job.id)?.payload).toEqual({ keep: true });
  });
});
