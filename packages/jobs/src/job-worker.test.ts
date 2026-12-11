import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  JobPermanentError,
  createJobHandlerRegistry,
  createJobWorker,
  type JobEvent,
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

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function setup() {
  const rig = openTestQueue(":memory:", createTestClock());
  opened.push(rig.db);
  const handlers = createJobHandlerRegistry();
  const events: JobEvent[] = [];
  const worker = createJobWorker({
    queue: rig.queue,
    handlers,
    tools: NO_TOOLS,
    workerId: "w1",
    leaseMs: 30,
    pollIntervalMs: 5,
    onEvent: (e) => events.push(e),
  });
  return { ...rig, handlers, events, worker };
}

const payloadSchema = z.object({ n: z.number() });

describe("worker", () => {
  it("runs a handler with a validated payload and completes the job", async () => {
    const { queue, handlers, worker } = setup();
    const seen: number[] = [];
    handlers.register({
      type: "demo",
      payloadSchema,
      run: (payload) => {
        seen.push(payload.n);
        return Promise.resolve(undefined);
      },
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 7 } });
    expect(await worker.runOnce()).toBe(true);
    expect(seen).toEqual([7]);
    expect(queue.get(job.id)?.status).toBe("succeeded");
    expect(await worker.runOnce()).toBe(false);
  });

  it("fails a job with no handler or an invalid payload, without running anything", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({ type: "demo", payloadSchema, run: () => Promise.reject(new Error("no")) });
    const a = queue.enqueue({ type: "unknown", payload: 1 }).job;
    const b = queue.enqueue({ type: "demo", payload: { n: "x" } }).job;
    await worker.runOnce();
    await worker.runOnce();
    expect(queue.get(a.id)?.lastErrorCode).toBe("no_handler");
    expect(queue.get(b.id)?.lastErrorCode).toBe("invalid_payload");
  });

  it("records a handler exception as a closed code and never stores its message", async () => {
    const { queue, handlers, worker, events } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new Error("secret-canary-text")),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    const stored = queue.get(job.id);
    expect(stored).toMatchObject({ status: "failed", lastErrorCode: "handler_error" });
    expect(JSON.stringify([stored, queue.listAttempts(job.id), events])).not.toContain("canary");
  });

  it("retries a replay safe job after a handler error, until attempts run out", async () => {
    const { queue, handlers, worker, events } = setup();
    let calls = 0;
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => {
        calls += 1;
        return Promise.reject(new Error("x"));
      },
    });
    const { job } = queue.enqueue({
      type: "demo",
      payload: { n: 1 },
      replaySafe: true,
      maxAttempts: 2,
    });
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("queued");
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("failed");
    expect(calls).toBe(2);
    expect(events.map((e) => e.status)).toContain("retrying");
    expect(queue.listAttempts(job.id)).toHaveLength(2);
  });

  it("does not retry a permanent error", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new JobPermanentError("bad_target")),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true });
    await worker.runOnce();
    expect(queue.get(job.id)).toMatchObject({ status: "failed", lastErrorCode: "bad_target" });
  });

  it("pauses a job whose handler asks for approval", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.resolve({ status: "awaiting_approval", approvalId: "apr_A1" }),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(queue.get(job.id)).toMatchObject({ status: "awaiting_approval", approvalId: "apr_A1" });
  });

  it("gives the handler the tool port, so an acting job goes through the pipeline", async () => {
    const rig = openTestQueue(":memory:", createTestClock());
    opened.push(rig.db);
    const calls: string[] = [];
    const handlers = createJobHandlerRegistry();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: async (_payload, context) => {
        const result = await context.tools.call({
          jobId: context.job.id,
          toolId: "obsidian.create",
          arguments: {},
        });
        return result.status === "awaiting_approval"
          ? { status: "awaiting_approval", approvalId: result.approvalId }
          : undefined;
      },
    });
    const worker = createJobWorker({
      queue: rig.queue,
      handlers,
      workerId: "w1",
      tools: {
        call: (request) => {
          calls.push(request.toolId);
          return Promise.resolve({ status: "awaiting_approval", approvalId: "apr_P1" });
        },
      },
    });
    const { job } = rig.queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(calls).toEqual(["obsidian.create"]);
    expect(rig.queue.get(job.id)?.status).toBe("awaiting_approval");
  });

  it("extends the lease of a long job so recovery leaves it alone", async () => {
    const { queue, handlers, worker, clock } = setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    handlers.register({
      type: "demo",
      payloadSchema,
      run: async () => {
        await gate;
        return undefined;
      },
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true });
    const done = worker.runOnce();
    await until(() => queue.get(job.id)?.status === "running");
    const first = queue.get(job.id)?.leaseUntil;
    (clock as ReturnType<typeof createTestClock>).advance(25);
    await until(() => queue.get(job.id)?.leaseUntil !== first);
    expect(queue.recoverExpired().requeued).toEqual([]);
    release();
    await done;
    expect(queue.get(job.id)?.status).toBe("succeeded");
  });

  it("cancels a running job: the handler is aborted and the job ends cancelled", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: (_payload, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => {
            resolve(undefined);
          });
        }),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    const done = worker.runOnce();
    await until(() => queue.get(job.id)?.status === "running");
    expect(queue.cancel(job.id)).toBe("cancel_requested");
    await done;
    expect(queue.get(job.id)?.status).toBe("cancelled");
    expect(queue.listAttempts(job.id)[0]?.outcome).toBe("cancelled");
  });

  it("start polls and runs due jobs, and stop aborts a running one without replaying it", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: (_payload, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => {
            resolve(undefined);
          });
        }),
    });
    handlers.register({
      type: "quick",
      payloadSchema,
      run: () => Promise.resolve(undefined),
    });
    const quick = queue.enqueue({ type: "quick", payload: { n: 1 } }).job;
    worker.start();
    await until(() => queue.get(quick.id)?.status === "succeeded");
    const slow = queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true }).job;
    await until(() => queue.get(slow.id)?.status === "running");
    await worker.stop();
    // Shutdown leaves the row to recovery: nothing replays it here.
    expect(queue.get(slow.id)?.status).toBe("running");
    expect(queue.recoverExpired({ ignoreLease: true }).requeued).toEqual([slow.id]);
  });
});

describe("review fixes", () => {
  it("a permanent error with an invalid code falls back and the job is not left running", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: () => Promise.reject(new JobPermanentError("Bad Code!")),
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(queue.get(job.id)).toMatchObject({ status: "failed", lastErrorCode: "handler_failed" });
  });

  it("a queue failure while settling still ends the job", async () => {
    const rig = openTestQueue(":memory:", createTestClock());
    opened.push(rig.db);
    const handlers = createJobHandlerRegistry();
    handlers.register({ type: "demo", payloadSchema, run: () => Promise.resolve(undefined) });
    const codes: string[] = [];
    let first = true;
    const queue = {
      ...rig.queue,
      complete: () => {
        if (first) {
          first = false;
          throw new Error("db busy");
        }
        return false;
      },
    };
    const worker = createJobWorker({
      queue,
      handlers,
      tools: NO_TOOLS,
      workerId: "w1",
      onError: (c) => codes.push(c),
    });
    const { job } = rig.queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(codes).toContain("settle_failed");
    expect(rig.queue.get(job.id)?.status).toBe("failed");
  });

  it("recovers an expired lease on a timer and stops the timer on stop", async () => {
    const rig = openTestQueue(":memory:", createTestClock());
    opened.push(rig.db);
    const worker = createJobWorker({
      queue: rig.queue,
      handlers: createJobHandlerRegistry(),
      tools: NO_TOOLS,
      workerId: "w1",
      pollIntervalMs: 100_000,
      recoverIntervalMs: 5,
    });
    const { job } = rig.queue.enqueue({ type: "demo", payload: 1, replaySafe: true });
    rig.queue.claimNext("dead", 1000);
    (rig.clock as ReturnType<typeof createTestClock>).advance(2000);
    worker.start();
    await until(() => rig.queue.get(job.id)?.status !== "running");
    await worker.stop();
    expect(rig.queue.get(job.id)?.status).toBe("queued");
  });

  it("a handler that finished before the cancel took effect is recorded as succeeded", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: (_p, context) => {
        queue.cancel(context.job.id);
        return Promise.resolve(undefined);
      },
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("succeeded");
  });

  it("a cancel before an approval pause cancels the job", async () => {
    const { queue, handlers, worker } = setup();
    handlers.register({
      type: "demo",
      payloadSchema,
      run: (_p, context) => {
        queue.cancel(context.job.id);
        return Promise.resolve({ status: "awaiting_approval", approvalId: "apr_A1" });
      },
    });
    const { job } = queue.enqueue({ type: "demo", payload: { n: 1 } });
    await worker.runOnce();
    expect(queue.get(job.id)?.status).toBe("cancelled");
  });
});

describe("handler registry", () => {
  it("refuses a duplicate or invalid type", () => {
    const handlers = createJobHandlerRegistry();
    const handler = { type: "demo", payloadSchema, run: () => Promise.resolve(undefined) };
    handlers.register(handler);
    expect(() => {
      handlers.register(handler);
    }).toThrow();
    expect(() => {
      handlers.register({ ...handler, type: "Bad Type" });
    }).toThrow();
    expect(handlers.types()).toEqual(["demo"]);
  });
});

describe("worker liveness mark (P10-03)", () => {
  it("is unset before start, marks on start and on every idle tick, and reports its own interval", async () => {
    const rig = openTestQueue(":memory:", createTestClock());
    opened.push(rig.db);
    let nowMs = 1_000;
    const worker = createJobWorker({
      queue: rig.queue,
      handlers: createJobHandlerRegistry(),
      tools: NO_TOOLS,
      workerId: "w1",
      leaseMs: 30_000,
      pollIntervalMs: 5,
      now: () => nowMs,
    });
    expect(worker.lastAliveAtMs()).toBeUndefined();
    expect(worker.aliveIntervalMs).toBe(10_000);
    worker.start();
    expect(worker.lastAliveAtMs()).toBe(1_000);
    nowMs = 2_000;
    await until(() => worker.lastAliveAtMs() === 2_000);
    await worker.stop();
  });
});
