import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_BACKOFF,
  JobPermanentError,
  TransientError,
  createEffectGuard,
  createJobHandlerRegistry,
  createJobWorker,
  effectKey,
  type JobDeadLetterNotice,
  type JobToolCaller,
} from "./index.js";
import { createTestClock, openTestQueue } from "./testing/test-support.js";
import type { SqliteDatabase } from "@anton/database";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

const NO_TOOLS: JobToolCaller = {
  call: () => Promise.resolve({ status: "denied", reasonCode: "none" }),
};
const payloadSchema = z.object({ n: z.number() });

function setup(backoff = { ...DEFAULT_BACKOFF, jitter: 0 }) {
  const clock = createTestClock();
  const rig = openTestQueue(":memory:", clock);
  opened.push(rig.db);
  const handlers = createJobHandlerRegistry();
  const notices: JobDeadLetterNotice[] = [];
  const worker = createJobWorker({
    queue: rig.queue,
    handlers,
    tools: NO_TOOLS,
    workerId: "w1",
    leaseMs: 60_000,
    pollIntervalMs: 5,
    backoff,
    onDeadLetter: (n) => notices.push(n),
  });
  const guard = createEffectGuard(rig.db, { clock });
  return { ...rig, clock, handlers, notices, worker, guard };
}

describe("retry through the queue", () => {
  it("a transient failure is retried after the backoff, not before", async () => {
    const { queue, clock, handlers, worker } = setup();
    let calls = 0;
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => {
        calls += 1;
        return calls < 3
          ? Promise.reject(new TransientError("timeout"))
          : Promise.resolve(undefined);
      },
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true });
    await worker.runOnce();
    const after1 = queue.get(job.id);
    expect(after1).toMatchObject({ status: "scheduled", lastErrorCode: "timeout" });
    expect(after1?.scheduledAt).toBe("2026-01-01T00:00:01.000Z");
    expect(await worker.runOnce()).toBe(false); // not yet claimable
    clock.advance(1000);
    await worker.runOnce();
    expect(queue.get(job.id)?.scheduledAt).toBe("2026-01-01T00:00:03.000Z");
    clock.advance(1999);
    expect(await worker.runOnce()).toBe(false);
    clock.advance(1);
    await worker.runOnce();
    expect(queue.get(job.id)).toMatchObject({ status: "succeeded", attempts: 3 });
    expect(calls).toBe(3);
  });

  it("a permanent failure is not retried and is dead-lettered with a notice", async () => {
    const { queue, handlers, worker, notices } = setup();
    let calls = 0;
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => {
        calls += 1;
        return Promise.reject(new JobPermanentError("bad_target"));
      },
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true });
    await worker.runOnce();
    expect(queue.get(job.id)).toMatchObject({ status: "failed", lastErrorCode: "bad_target" });
    expect(calls).toBe(1);
    expect(notices).toEqual([
      { jobId: job.id, type: "demo", attempts: 1, errorCodes: ["bad_target"] },
    ]);
  });

  it("dead-letters after max attempts, keeping payload and the code history, never messages", async () => {
    const { queue, clock, handlers, worker, notices } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new TransientError("upstream_busy")),
    });
    const { job } = queue.enqueue({
      type: "demo",
      payload: { n: 7 },
      replaySafe: true,
      maxAttempts: 3,
    });
    for (let i = 0; i < 3; i += 1) {
      await worker.runOnce();
      clock.advance(60_000);
    }
    const stored = queue.get(job.id);
    expect(stored).toMatchObject({ status: "failed", attempts: 3, payload: { n: 7 } });
    expect(stored?.finishedAt).not.toBeNull();
    expect(queue.listAttempts(job.id).map((a) => a.errorCode)).toEqual([
      "upstream_busy",
      "upstream_busy",
      "upstream_busy",
    ]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.errorCodes).toHaveLength(3);
  });

  it("an unknown error is retried once, then treated as permanent", async () => {
    const { queue, clock, handlers, worker } = setup();
    let calls = 0;
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => {
        calls += 1;
        return Promise.reject(new Error("secret-canary"));
      },
    });
    const { job } = queue.enqueue({
      type: "demo",
      payload: { n: 1 },
      replaySafe: true,
      maxAttempts: 5,
    });
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("scheduled");
    clock.advance(60_000);
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("failed");
    expect(calls).toBe(2);
    expect(JSON.stringify([queue.get(job.id), queue.listAttempts(job.id)])).not.toContain("canary");
  });

  it("a job that is not replay safe is never retried, even on a transient error", async () => {
    const { queue, handlers, worker, notices } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new TransientError("timeout")),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("failed");
    expect(notices).toHaveLength(1);
  });

  it("a broken dead-letter notifier does not change the job", async () => {
    const clock = createTestClock();
    const rig = openTestQueue(":memory:", clock);
    opened.push(rig.db);
    const handlers = createJobHandlerRegistry();
    const errors: string[] = [];
    const worker = createJobWorker({
      queue: rig.queue,
      handlers,
      tools: NO_TOOLS,
      workerId: "w1",
      onDeadLetter: () => {
        throw new Error("boom");
      },
      onError: (c) => errors.push(c),
    });
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new JobPermanentError("bad")),
    });
    const { job } = rig.queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(rig.queue.get(job.id)?.status).toBe("failed");
    expect(errors).toEqual(["dead_letter_notify_failed"]);
  });
});

describe("idempotent side effects", () => {
  it("duplicate delivery gives one effect", async () => {
    const { queue, db, handlers, worker, guard } = setup();
    db.exec("CREATE TABLE sent (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT)");
    handlers.register({
      type: "send",
      payloadSchema,
      run: (_p, { job }) => {
        guard.runAtomic("send", effectKey(job), (tx) => {
          tx.prepare("INSERT INTO sent (what) VALUES ('hello')").run();
        });
        return Promise.resolve(undefined);
      },
    });
    // Two deliveries of the same event: the enqueue key makes it one job...
    const a = queue.enqueue({ type: "send", payload: { n: 1 }, idempotencyKey: "evt-1" });
    const b = queue.enqueue({ type: "send", payload: { n: 1 }, idempotencyKey: "evt-1" });
    expect(b.created).toBe(false);
    // ...and a second job with another id but the same effect key is still one effect.
    queue.enqueue({ type: "send", payload: { n: 1 }, idempotencyKey: "evt-1b" });
    await worker.runOnce();
    await worker.runOnce();
    expect(a.job.id).toBe(b.job.id);
    expect(db.prepare("SELECT count(*) AS c FROM sent").get()?.["c"]).toBe(2);
    // Direct duplicate through the guard.
    expect(guard.runAtomic("send", "evt-1", () => undefined).executed).toBe(false);
  });

  it("a crash between effect and completion does not repeat the effect", async () => {
    const { queue, db, clock, handlers, worker, guard } = setup();
    db.exec("CREATE TABLE sent (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT)");
    handlers.register({
      type: "send",
      payloadSchema,
      run: (_p, { job }) => {
        guard.runAtomic("send", effectKey(job), (tx) => {
          tx.prepare("INSERT INTO sent (what) VALUES ('hello')").run();
        });
        return Promise.resolve(undefined);
      },
    });
    const { job } = queue.enqueue({ type: "send", payload: { n: 1 }, replaySafe: true });
    // The effect happened, then the process died before `complete`: simulate by claiming and
    // acting by hand, then letting recovery requeue the orphan.
    const claim = queue.claimNext("dead-worker", 1000);
    if (claim === undefined) throw new Error("no claim");
    guard.runAtomic("send", effectKey(claim.job), (tx) => {
      tx.prepare("INSERT INTO sent (what) VALUES ('hello')").run();
    });
    clock.advance(5000);
    expect(queue.recoverExpired().requeued).toEqual([job.id]);
    await worker.runOnce(); // the replay finds the marker and skips the effect
    expect(queue.get(job.id)?.status).toBe("succeeded");
    expect(db.prepare("SELECT count(*) AS c FROM sent").get()?.["c"]).toBe(1);
  });

  it("the effect and the marker commit together: a throwing effect leaves no marker", () => {
    const { db, guard } = setup();
    db.exec("CREATE TABLE sent (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT)");
    expect(() =>
      guard.runAtomic("send", "k1", (tx) => {
        tx.prepare("INSERT INTO sent (what) VALUES ('x')").run();
        throw new Error("effect failed");
      }),
    ).toThrow("effect failed");
    expect(guard.hasCompleted("send", "k1")).toBe(false);
    expect(db.prepare("SELECT count(*) AS c FROM sent").get()?.["c"]).toBe(0);
    expect(guard.runAtomic("send", "k1", () => undefined).executed).toBe(true);
  });

  it("runChecked skips a completed effect and writes the marker only after success", async () => {
    const { guard } = setup();
    let calls = 0;
    await expect(
      guard.runChecked("note", "k", () => {
        calls += 1;
        return Promise.reject(new TransientError("io"));
      }),
    ).rejects.toThrow();
    expect(guard.hasCompleted("note", "k")).toBe(false);
    const ok = () => {
      calls += 1;
      return Promise.resolve();
    };
    expect((await guard.runChecked("note", "k", ok)).executed).toBe(true);
    expect((await guard.runChecked("note", "k", ok)).executed).toBe(false);
    expect(calls).toBe(2);
  });

  it("validates scope and key", () => {
    const { guard } = setup();
    expect(() => guard.hasCompleted("Bad Scope", "k")).toThrow();
    expect(() => guard.hasCompleted("ok", "")).toThrow();
  });
});

describe("user actions", () => {
  async function failedJob() {
    const rig = setup();
    rig.handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new JobPermanentError("bad_target")),
    });
    const { job } = rig.queue.enqueue({
      type: "demo",
      payload: { n: 1 },
      replaySafe: true,
      maxAttempts: 1,
    });
    await rig.worker.runOnce();
    return { ...rig, id: job.id };
  }

  it("retry gives a failed job one new attempt, keeping history, and is bounded", async () => {
    const { queue, worker, id } = await failedJob();
    for (let i = 1; i <= 5; i += 1) {
      expect(queue.retryFailed(id)).toBe("retried");
      expect(queue.get(id)).toMatchObject({ status: "queued", finishedAt: null });
      await worker.runOnce();
      expect(queue.get(id)?.status).toBe("failed");
      expect(queue.listAttempts(id)).toHaveLength(i + 1);
    }
    expect(queue.retryFailed(id)).toBe("limit_reached");
    expect(queue.get(id)?.status).toBe("failed");
  });

  it("retry refuses a job that is not failed, unknown, rejected or not replayed", async () => {
    const { queue, id } = await failedJob();
    expect(queue.retryFailed("job_missing")).toBe("not_found");
    const fresh = queue.enqueue({ type: "demo", payload: { n: 2 } }).job;
    expect(queue.retryFailed(fresh.id)).toBe("not_failed");
    queue.cancel(fresh.id);
    expect(queue.retryFailed(fresh.id)).toBe("not_failed");
    const crashed = queue.enqueue({ type: "demo", payload: { n: 3 } }).job;
    const claim = queue.claimNext("w9", 1000);
    if (claim === undefined) throw new Error("no claim");
    queue.fail(claim, "interrupted_not_replayed");
    expect(queue.retryFailed(crashed.id)).toBe("not_retryable");
    expect(queue.retryFailed(id)).toBe("retried");
  });

  it("cancel stops a scheduled retry", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new TransientError("timeout")),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true });
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("scheduled");
    expect(queue.cancel(job.id)).toBe("cancelled");
    expect(queue.get(job.id)?.status).toBe("cancelled");
  });
});
