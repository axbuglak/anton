import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";
import { createSystemClock } from "./clock/system-clock.js";
import { createIdGenerator } from "./ids/create-id-generator.js";
import type { Logger } from "./logging/logger.js";
import { wireJobs } from "./wire-jobs.js";
import { wireNotifications } from "./wire-notifications.js";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

function silentLogger(): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

it("a job that runs out of attempts produces one job_failed notification with ids only", async () => {
  const database = openDatabase({ path: ":memory:" });
  opened.push(database);
  migrateDatabase(database);
  const clock = createSystemClock();
  const ids = createIdGenerator();
  const notifications = wireNotifications({
    database,
    clock,
    ids,
    logger: silentLogger(),
    config: { quietHours: undefined, timeZone: "UTC", rateLimitMax: 10, retentionDays: 0 },
  });
  const jobs = wireJobs({
    database,
    clock,
    ids,
    logger: silentLogger(),
    onDeadLetter: (notice) => {
      notifications.service.notifyJobFailed(notice);
    },
  });
  jobs.handlers.register({
    type: "demo",
    payloadSchema: z.object({ text: z.string() }),
    run: () => Promise.reject(new Error("payload-canary leaked in an error message")),
  });
  // The same failing job, again and again: one collapsed notification per distinct job id.
  const { job } = jobs.queue.enqueue({
    type: "demo",
    payload: { text: "payload-canary" },
    maxAttempts: 1,
  });
  const deadline = Date.now() + 5000;
  while (jobs.queue.get(job.id)?.status !== "failed") {
    if (Date.now() > deadline) throw new Error("job did not fail");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await jobs.stop();
  notifications.stop();
  const deadline2 = Date.now() + 2000;
  while (notifications.service.unreadCount() === 0 && Date.now() < deadline2) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const [only] = notifications.service.list({ limit: 5 }).items;
  expect(only).toMatchObject({ kind: "job_failed" });
  expect(only?.body).toContain(job.id);
  expect(JSON.stringify(only)).not.toContain("canary");
});

it("a live in-app subscriber hears the notification", () => {
  const database = openDatabase({ path: ":memory:" });
  opened.push(database);
  migrateDatabase(database);
  const notifications = wireNotifications({
    database,
    clock: createSystemClock(),
    ids: createIdGenerator(),
    logger: silentLogger(),
    config: { quietHours: "22:00-07:00", timeZone: "UTC", rateLimitMax: 10, retentionDays: 30 },
  });
  const heard: string[] = [];
  notifications.inApp.subscribe((event) => heard.push(event.notification.body));
  notifications.service.notifyReminder("sched_stretch");
  notifications.stop();
  // Quiet hours do not hide the in-app list.
  expect(heard).toEqual(["A reminder fired (sched_stretch)."]);
});
