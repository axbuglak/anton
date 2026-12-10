import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createJobHandlerRegistry, createJobWorker } from "./index.js";
import { createTestClock, openTestQueue } from "./testing/test-support.js";
import type { SqliteDatabase } from "@anton/database";

const opened: SqliteDatabase[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("jobs survive a restart: replay safe finishes, the one that may have acted does not rerun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "anton-jobs-"));
  dirs.push(dir);
  const path = join(dir, "t.db");
  const clock = createTestClock();

  // First process: claims two jobs, then dies (the handle is closed without finishing).
  const before = openTestQueue(path, clock);
  const safe = before.queue.enqueue({ type: "demo", payload: { n: 1 }, replaySafe: true }).job;
  const risky = before.queue.enqueue({ type: "demo", payload: { n: 2 } }).job;
  const waiting = before.queue.enqueue({ type: "demo", payload: { n: 3 } }).job;
  before.queue.claimNext("w1", 60_000);
  before.queue.claimNext("w1", 60_000);
  before.db.close();

  // Second process: boot recovery, then the worker.
  const after = openTestQueue(path, clock);
  opened.push(after.db);
  const recovery = after.queue.recoverExpired({ ignoreLease: true });
  expect(recovery.requeued).toEqual([safe.id]);
  expect(recovery.failed).toEqual([risky.id]);

  const ran: number[] = [];
  const handlers = createJobHandlerRegistry();
  handlers.register({
    type: "demo",
    payloadSchema: z.object({ n: z.number() }),
    run: (payload) => {
      ran.push(payload.n);
      return Promise.resolve(undefined);
    },
  });
  const worker = createJobWorker({
    queue: after.queue,
    handlers,
    tools: { call: () => Promise.resolve({ status: "denied", reasonCode: "none" }) },
    workerId: "w2",
  });
  while (await worker.runOnce()) {
    // drain
  }
  expect(ran.sort()).toEqual([1, 3]);
  expect(after.queue.get(safe.id)?.status).toBe("succeeded");
  expect(after.queue.get(waiting.id)?.status).toBe("succeeded");
  expect(after.queue.get(risky.id)).toMatchObject({ status: "failed" });
  expect(after.queue.listAttempts(safe.id).map((a) => a.outcome)).toEqual([
    "lease_expired",
    "succeeded",
  ]);
});
