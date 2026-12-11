import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";
import { createJobHandlerRegistry, generateVapidKeyPair, type PushSender } from "@anton/jobs";
import { afterEach, describe, expect, it } from "vitest";
import { createSystemClock } from "./clock/system-clock.js";
import { createIdGenerator } from "./ids/create-id-generator.js";
import type { Logger } from "./logging/logger.js";
import { wireJobs } from "./wire-jobs.js";
import { wireNotifications } from "./wire-notifications.js";
import { createDeadLetterNotifier, createReminderNotifier } from "./start-server.js";
import { wirePush } from "./wire-push.js";
import { createSqliteScheduleStore, createScheduleService } from "@anton/jobs";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

function silentLogger(lines: unknown[] = []): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: (fields) => void lines.push(fields),
    warn: (fields) => void lines.push(fields),
    error: (fields) => void lines.push(fields),
    child: () => logger,
  };
  return logger;
}
const NOTIFY = { quietHours: undefined, timeZone: "UTC", rateLimitMax: 10, retentionDays: 0 };

function openDb(): SqliteDatabase {
  const db = openDatabase({ path: ":memory:" });
  opened.push(db);
  migrateDatabase(db);
  return db;
}

describe("wirePush", () => {
  it("is off without VAPID keys: no channel, config says disabled", () => {
    const stack = wirePush({
      database: openDb(),
      clock: createSystemClock(),
      ids: createIdGenerator(),
      logger: silentLogger(),
      config: { vapid: undefined, endpointAllowlist: ["fcm.googleapis.com"] },
    });
    expect(stack.channel).toBeUndefined();
    expect(stack.api.vapidPublicKey).toBeUndefined();
    stack.attach({ queue: { enqueue: () => undefined }, handlers: createJobHandlerRegistry() });
  });

  it("an approval reaches a registered device through the real queue and worker, payload fixed", async () => {
    const database = openDb();
    const clock = createSystemClock();
    const ids = createIdGenerator();
    const sent: { payload: string; endpoint: string }[] = [];
    const sender: PushSender = {
      send: (target, payload) => {
        sent.push({ payload, endpoint: target.endpoint });
        return Promise.resolve({ status: "sent" });
      },
    };
    const keys = generateVapidKeyPair();
    const push = wirePush({
      database,
      clock,
      ids,
      logger: silentLogger(),
      config: {
        vapid: { ...keys, subject: "mailto:a@example.invalid" },
        endpointAllowlist: ["fcm.googleapis.com"],
      },
      sender,
    });
    const notifications = wireNotifications({
      database,
      clock,
      ids,
      logger: silentLogger(),
      config: NOTIFY,
      extraChannels: push.channel === undefined ? [] : [push.channel],
    });
    const jobs = wireJobs({ database, clock, ids, logger: silentLogger() });
    push.attach(jobs);
    const device = (await import("node:crypto")).createECDH("prime256v1");
    device.generateKeys();
    push.store.add({
      sessionId: null,
      endpoint: "https://fcm.googleapis.com/send/abc",
      p256dh: device.getPublicKey().toString("base64url"),
      auth: Buffer.alloc(16, 1).toString("base64url"),
    });
    notifications.service.notifyApprovalNeeded({
      approvalId: "apr_SECRETISH",
      toolId: "obsidian.create",
    });
    const { vi } = await import("vitest");
    await vi.waitFor(
      () => {
        expect(sent).toHaveLength(1);
      },
      { timeout: 8000 },
    );
    const payload = JSON.parse(sent[0]?.payload ?? "") as Record<string, string>;
    expect(Object.keys(payload)).toEqual(["kind", "id", "title", "body"]);
    expect(payload["kind"]).toBe("approval_needed");
    expect(sent[0]?.payload).not.toMatch(/SECRETISH|obsidian/);
    await jobs.stop();
    notifications.stop();
  });
});

describe("reminder notifier", () => {
  it("a fired reminder makes one notification and never carries the message text", async () => {
    const database = openDb();
    const clock = createSystemClock();
    const ids = createIdGenerator();
    const notifications = wireNotifications({
      database,
      clock,
      ids,
      logger: silentLogger(),
      config: NOTIFY,
    });
    const store = createSqliteScheduleStore(database, { clock, ids });
    const service = createScheduleService({ store, clock });
    const schedule = service.create({
      when: { kind: "once", at: new Date(Date.now() + 1200).toISOString() },
      message: "call the lawyer about the divorce",
      timezone: "UTC",
      catchUp: "run_once",
    });
    const jobs = wireJobs({
      database,
      clock,
      ids,
      logger: silentLogger(),
      schedules: {
        store,
        service,
        notifier: createReminderNotifier(notifications.service),
        tickIntervalMs: 200,
      },
    });
    const { vi } = await import("vitest");
    await vi.waitFor(
      () => {
        expect(notifications.service.unreadCount()).toBe(1);
      },
      { timeout: 8000 },
    );
    await jobs.stop();
    const page = notifications.service.list({ limit: 10 });
    expect(page.items).toHaveLength(1);
    const text = JSON.stringify(page.items);
    expect(text).toContain(schedule.id.replace(/[^A-Za-z0-9_.:-]/g, ""));
    expect(text).not.toMatch(/lawyer|divorce/);
    notifications.stop();
  });
});

describe("a failing push cannot loop", () => {
  it("push.deliver that always fails dead-letters without raising a new push job", async () => {
    const database = openDb();
    const clock = createSystemClock();
    const ids = createIdGenerator();
    const sender: PushSender = {
      send: () => Promise.resolve({ status: "rejected", code: "push_http_400" }),
    };
    const keys = generateVapidKeyPair();
    const push = wirePush({
      database,
      clock,
      ids,
      logger: silentLogger(),
      config: {
        vapid: { ...keys, subject: "mailto:a@example.invalid" },
        endpointAllowlist: ["fcm.googleapis.com"],
      },
      sender,
    });
    const notifications = wireNotifications({
      database,
      clock,
      ids,
      logger: silentLogger(),
      config: NOTIFY,
      extraChannels: push.channel === undefined ? [] : [push.channel],
    });
    const notify = createDeadLetterNotifier(notifications.service);
    const jobs = wireJobs({ database, clock, ids, logger: silentLogger(), onDeadLetter: notify });
    push.attach(jobs);
    const device = (await import("node:crypto")).createECDH("prime256v1");
    device.generateKeys();
    push.store.add({
      sessionId: null,
      endpoint: "https://fcm.googleapis.com/send/abc",
      p256dh: device.getPublicKey().toString("base64url"),
      auth: Buffer.alloc(16, 1).toString("base64url"),
    });
    notifications.service.notifyApprovalNeeded({ approvalId: "apr_1", toolId: "t.x" });
    const { vi } = await import("vitest");
    const count = (): number =>
      (
        database.prepare("SELECT count(*) AS n FROM jobs WHERE type = 'push.deliver'").get() as {
          n: number;
        }
      ).n;
    await vi.waitFor(
      () => {
        const row = database
          .prepare("SELECT status FROM jobs WHERE type = 'push.deliver'")
          .get() as { status: string } | undefined;
        expect(row?.status).toBe("failed");
      },
      { timeout: 8000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(count()).toBe(1);
    expect(notifications.service.list({ limit: 10 }).items.map((i) => i.kind)).toEqual([
      "approval_needed",
    ]);
    await jobs.stop();
    notifications.stop();
  });
});
