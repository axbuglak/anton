import { afterEach, expect, it, vi } from "vitest";
import { createScheduleService, createSqliteScheduleStore } from "@anton/jobs";
import { z } from "zod";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";
import { createSystemClock } from "./clock/system-clock.js";
import { createIdGenerator } from "./ids/create-id-generator.js";
import type { Logger } from "./logging/logger.js";
import { wireJobs } from "./wire-jobs.js";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

function silentLogger(lines: unknown[]): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: (fields) => void lines.push(fields),
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

it("runs a registered job in the background and logs no payload", async () => {
  const database = openDatabase({ path: ":memory:" });
  opened.push(database);
  migrateDatabase(database);
  const lines: unknown[] = [];
  const jobs = wireJobs({
    database,
    clock: createSystemClock(),
    ids: createIdGenerator(),
    logger: silentLogger(lines),
  });
  jobs.handlers.register({
    type: "demo",
    payloadSchema: z.object({ text: z.string() }),
    run: () => Promise.resolve(undefined),
  });
  const { job } = jobs.queue.enqueue({ type: "demo", payload: { text: "payload-canary" } });
  const deadline = Date.now() + 5000;
  while (jobs.queue.get(job.id)?.status !== "succeeded") {
    if (Date.now() > deadline) throw new Error("job did not finish");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await jobs.stop();
  expect(JSON.stringify(lines)).not.toContain("canary");
});

it("fires a due reminder through the queue to the notifier, and a restart does not repeat it", async () => {
  const database = openDatabase({ path: ":memory:" });
  opened.push(database);
  migrateDatabase(database);
  const clock = createSystemClock();
  const ids = createIdGenerator();
  const store = createSqliteScheduleStore(database, { clock, ids });
  const service = createScheduleService({ store, clock });
  const seen: string[] = [];
  const notifier = {
    notify: (reminder: { message: string }) => (seen.push(reminder.message), Promise.resolve()),
  };
  const schedule = service.create({
    when: { kind: "once", at: new Date(Date.now() + 1500).toISOString() },
    message: "reminder-canary",
    timezone: "UTC",
    catchUp: "run_once",
  });
  const lines: unknown[] = [];
  const boot = () =>
    wireJobs({
      database,
      clock,
      ids,
      logger: silentLogger(lines),
      schedules: { store, service, notifier, tickIntervalMs: 200 },
    });
  const first = boot();
  await vi.waitFor(
    () => {
      expect(seen).toEqual(["reminder-canary"]);
    },
    { timeout: 8000 },
  );
  await first.stop();
  const second = boot();
  await second.stop();
  expect(seen).toHaveLength(1);
  expect(store.get(schedule.id)?.nextRunAt).toBeNull();
  expect(JSON.stringify(lines)).not.toContain("canary");
});
