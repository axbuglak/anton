import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";
import type { ScheduleError } from "../index.js";
import {
  NOOP_REMINDER_NOTIFIER,
  REMINDER_JOB_TYPE,
  createEffectGuard,
  createJobHandlerRegistry,
  createJobWorker,
  createReminderHandler,
  createScheduleDeadLetterHook,
  createScheduleService,
  createScheduler,
  createSqliteJobQueue,
  createSqliteScheduleStore,
  type JobDeadLetterNotice,
  type Reminder,
  type ReminderNotifier,
} from "../index.js";
import { createTestClock, createTestIds } from "../testing/test-support.js";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

function rig(start = "2026-01-01T10:00:00.000Z", db?: SqliteDatabase) {
  const clock = createTestClock(start);
  const ids = createTestIds();
  const database = db ?? openDatabase({ path: ":memory:" });
  if (db === undefined) {
    migrateDatabase(database);
    opened.push(database);
  }
  // The dead-letter port lives on the queue (ADR-0051). The hook needs the queue and the
  // service, so the queue's callback reads a binding that is set once both exist.
  const hook: { current?: (notice: JobDeadLetterNotice) => void } = {};
  const queue = createSqliteJobQueue(database, {
    clock,
    ids,
    onDeadLetter: (notice) => hook.current?.(notice),
  });
  const store = createSqliteScheduleStore(database, { clock, ids });
  const service = createScheduleService({ store, clock });
  const scheduler = createScheduler({ store, queue, clock });
  return { clock, database, queue, store, service, scheduler, hook };
}

const MIN = 60_000;
const jobs = (db: SqliteDatabase): number =>
  Number(db.prepare("SELECT count(*) AS c FROM jobs").get()?.["c"]);

describe("create", () => {
  it("stores a one-off and computes the next run", () => {
    const { service } = rig();
    const s = service.create({
      when: { kind: "once", at: "2026-01-01T10:02:00.000Z" },
      message: "stretch",
      timezone: "Europe/Berlin",
      catchUp: "run_once",
    });
    expect(s).toMatchObject({ enabled: true, nextRunAt: "2026-01-01T10:02:00.000Z" });
  });

  it("refuses a past time, a bad zone, an empty or control-char message, too-frequent schedules", () => {
    const { service } = rig();
    const base = { message: "m", timezone: "UTC", catchUp: "skip" } as const;
    const code = (input: Parameters<typeof service.create>[0]): string => {
      try {
        service.create(input);
      } catch (error) {
        return (error as ScheduleError).code;
      }
      return "ok";
    };
    expect(code({ ...base, when: { kind: "once", at: "2026-01-01T09:00:00.000Z" } })).toBe(
      "run_at_in_past",
    );
    expect(
      code({ ...base, timezone: "Nope/Zone", when: { kind: "cron", cron: "0 9 * * *" } }),
    ).toBe("invalid_timezone");
    expect(code({ ...base, message: "  ", when: { kind: "cron", cron: "0 9 * * *" } })).toBe(
      "invalid_input",
    );
    expect(code({ ...base, message: "a\u0007b", when: { kind: "cron", cron: "0 9 * * *" } })).toBe(
      "invalid_input",
    );
    expect(code({ ...base, when: { kind: "cron", cron: "* * * * *" } })).toBe("interval_too_short");
    expect(code({ ...base, when: { kind: "interval", everyMinutes: 1 } })).toBe(
      "interval_too_short",
    );
  });

  it("caps the number of schedules", () => {
    const { clock, database } = rig();
    const ids = createTestIds();
    const store = createSqliteScheduleStore(database, { clock, ids });
    const service = createScheduleService({ store, clock, maxActive: 2 });
    const make = () =>
      service.create({
        when: { kind: "interval", everyMinutes: 10 },
        message: "m",
        timezone: "UTC",
        catchUp: "skip",
      });
    make();
    make();
    expect(make).toThrow(expect.objectContaining({ code: "limit_reached" }));
  });
});

describe("tick", () => {
  it("enqueues a due reminder once, even with a double tick", () => {
    const { clock, service, scheduler, queue, database } = rig();
    service.create({
      when: { kind: "once", at: "2026-01-01T10:02:00.000Z" },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    expect(scheduler.tick().enqueued).toBe(0);
    clock.advance(2 * MIN);
    expect(scheduler.tick()).toMatchObject({ enqueued: 1, duplicates: 0 });
    expect(scheduler.tick().enqueued).toBe(0);
    expect(jobs(database)).toBe(1);
    const job = queue.claimNext("w", 30_000)?.job;
    expect(job?.type).toBe(REMINDER_JOB_TYPE);
    // The payload holds ids and a time, never the text.
    expect(JSON.stringify(job?.payload)).not.toContain('"m"');
  });

  it("a crash between enqueue and advance cannot double-enqueue: the second tick sees the key", () => {
    const { clock, service, store, scheduler, database } = rig();
    const s = service.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    clock.advance(10 * MIN);
    scheduler.tick();
    // Simulate the crash: put the schedule back to the slot it had before advancing.
    database
      .prepare("UPDATE schedules SET next_run_at = ? WHERE id = ?")
      .run("2026-01-01T10:10:00.000Z", s.id);
    expect(scheduler.tick()).toMatchObject({ enqueued: 0, duplicates: 1 });
    expect(jobs(database)).toBe(1);
    expect(store.get(s.id)?.nextRunAt).toBe("2026-01-01T10:20:00.000Z");
  });

  it("a restart (new scheduler over the same database) does not repeat a slot", () => {
    const first = rig();
    first.service.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    first.clock.advance(10 * MIN);
    first.scheduler.tick();
    const again = createScheduler({
      store: first.store,
      queue: first.queue,
      clock: first.clock,
    });
    expect(again.tick().enqueued).toBe(0);
    expect(jobs(first.database)).toBe(1);
  });

  it("a disabled schedule never fires", () => {
    const { clock, service, scheduler, database } = rig();
    const s = service.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    service.pause(s.id);
    clock.advance(60 * MIN);
    expect(scheduler.tick().enqueued).toBe(0);
    expect(jobs(database)).toBe(0);
  });

  it("a deleted schedule never fires", () => {
    const { clock, service, scheduler, database } = rig();
    const s = service.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    service.delete(s.id);
    clock.advance(60 * MIN);
    scheduler.tick();
    expect(jobs(database)).toBe(0);
  });

  it("on time: a one-off fires then has no next run", () => {
    const { clock, service, store, scheduler } = rig();
    const s = service.create({
      when: { kind: "once", at: "2026-01-01T10:02:00.000Z" },
      message: "m",
      timezone: "UTC",
      catchUp: "skip",
    });
    clock.advance(2 * MIN);
    scheduler.tick();
    expect(store.get(s.id)).toMatchObject({
      nextRunAt: null,
      lastRunAt: "2026-01-01T10:02:00.000Z",
    });
  });
});

describe("missed runs after downtime", () => {
  const hourly = { kind: "cron", cron: "0 * * * *" } as const;

  it("run_once: many missed slots become exactly one job", () => {
    const { clock, service, scheduler, database, store } = rig("2026-01-01T10:30:00.000Z");
    const s = service.create({ when: hourly, message: "m", timezone: "UTC", catchUp: "run_once" });
    clock.advance(5 * 60 * MIN + 10 * MIN); // down for five hours
    expect(scheduler.tick()).toMatchObject({ enqueued: 1, skipped: 4 });
    expect(jobs(database)).toBe(1);
    expect(store.get(s.id)?.nextRunAt).toBe("2026-01-01T16:00:00.000Z");
  });

  it("skip: late slots are dropped and the schedule moves to the next future slot", () => {
    const { clock, service, scheduler, database, store } = rig("2026-01-01T10:30:00.000Z");
    const s = service.create({ when: hourly, message: "m", timezone: "UTC", catchUp: "skip" });
    clock.advance(5 * 60 * MIN + 10 * MIN);
    expect(scheduler.tick().enqueued).toBe(0);
    expect(jobs(database)).toBe(0);
    expect(store.get(s.id)?.nextRunAt).toBe("2026-01-01T16:00:00.000Z");
  });

  it("skip still fires a slot that is on time", () => {
    const { clock, service, scheduler, database } = rig("2026-01-01T10:30:00.000Z");
    service.create({ when: hourly, message: "m", timezone: "UTC", catchUp: "skip" });
    clock.advance(30 * MIN + 20_000);
    expect(scheduler.tick().enqueued).toBe(1);
    expect(jobs(database)).toBe(1);
  });

  it("an interval after years of downtime is one job and a future next run", () => {
    const { clock, service, scheduler, store } = rig();
    const s = service.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    clock.advance(3 * 365 * 24 * 60 * MIN);
    expect(scheduler.tick().enqueued).toBe(1);
    expect(new Date(store.get(s.id)?.nextRunAt ?? 0).getTime()).toBeGreaterThan(
      clock.now().getTime(),
    );
  });
});

describe("DST with the fake clock", () => {
  it("a daily 02:30 Berlin schedule fires once on the spring-forward day", () => {
    const { clock, service, scheduler, database } = rig("2026-03-28T12:00:00.000Z");
    service.create({
      when: { kind: "cron", cron: "30 2 * * *" },
      message: "m",
      timezone: "Europe/Berlin",
      catchUp: "skip",
    });
    for (let step = 0; step < 4 * 24 * 4; step += 1) {
      clock.advance(15 * MIN);
      scheduler.tick();
    }
    const planned = database
      .prepare("SELECT json_extract(payload,'$.plannedAt') AS p FROM jobs ORDER BY scheduled_at")
      .all()
      .map((row) => String(row["p"]));
    expect(planned.filter((p) => p.startsWith("2026-03-29"))).toEqual(["2026-03-29T01:30:00.000Z"]);
    expect(planned.length).toBe(4);
  });

  it("a daily 02:30 Berlin schedule fires once on the fall-back day", () => {
    const { clock, service, scheduler, database } = rig("2026-10-24T12:00:00.000Z");
    service.create({
      when: { kind: "cron", cron: "30 2 * * *" },
      message: "m",
      timezone: "Europe/Berlin",
      catchUp: "skip",
    });
    for (let step = 0; step < 4 * 24 * 4; step += 1) {
      clock.advance(15 * MIN);
      scheduler.tick();
    }
    const planned = database
      .prepare("SELECT json_extract(payload,'$.plannedAt') AS p FROM jobs")
      .all()
      .map((row) => String(row["p"]));
    expect(planned.filter((p) => p.startsWith("2026-10-25"))).toHaveLength(1);
  });
});

describe("pause, resume, delete", () => {
  it("resume restarts a repeating schedule from now, not a burst of missed slots", () => {
    const { clock, service, scheduler, database } = rig();
    const s = service.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    service.pause(s.id);
    clock.advance(120 * MIN);
    const resumed = service.resume(s.id);
    expect(resumed).toMatchObject({ enabled: true, pauseReason: null });
    expect(resumed.nextRunAt).toBe(new Date(clock.now().getTime() + 10 * MIN).toISOString());
    expect(scheduler.tick().enqueued).toBe(0);
    expect(jobs(database)).toBe(0);
  });

  it("unknown ids give a closed not_found", () => {
    const { service } = rig();
    expect(() => service.pause("sch_missing")).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(() => {
      service.delete("sch_missing");
    }).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("the table refuses a row that is paused without a reason", () => {
    const { database } = rig();
    expect(() =>
      database
        .prepare(
          `INSERT INTO schedules (id, kind, expression, timezone, message, enabled, catch_up, created_at, updated_at)
           VALUES ('sch_x','interval','10','UTC','m',0,'skip','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();
  });
});

describe("reminder handler and dead-letter pause", () => {
  function worker(r: ReturnType<typeof rig>, notifier: ReminderNotifier, onDead = false) {
    const handlers = createJobHandlerRegistry();
    const guard = createEffectGuard(r.database, { clock: r.clock });
    handlers.register(
      createReminderHandler({ store: r.store, service: r.service, notifier, guard }),
    );
    if (onDead) {
      r.hook.current = createScheduleDeadLetterHook({ queue: r.queue, service: r.service });
    }
    return createJobWorker({
      queue: r.queue,
      handlers,
      tools: { call: () => Promise.resolve({ status: "denied", reasonCode: "x" }) },
      workerId: "t",
    });
  }

  it("delivers the stored text to the notifier once, and not after the schedule is paused", async () => {
    const r = rig();
    const seen: Reminder[] = [];
    const w = worker(r, { notify: (x) => (seen.push(x), Promise.resolve()) });
    const s = r.service.create({
      when: { kind: "once", at: "2026-01-01T10:02:00.000Z" },
      message: "drink water",
      timezone: "UTC",
      catchUp: "run_once",
    });
    r.clock.advance(2 * MIN);
    r.scheduler.tick();
    expect(await w.runOnce()).toBe(true);
    expect(seen).toEqual([
      { scheduleId: s.id, plannedAt: "2026-01-01T10:02:00.000Z", message: "drink water" },
    ]);
  });

  it("a schedule paused after the slot was queued does not notify", async () => {
    const r = rig();
    const seen: Reminder[] = [];
    const w = worker(r, { notify: (x) => (seen.push(x), Promise.resolve()) });
    const s = r.service.create({
      when: { kind: "once", at: "2026-01-01T10:02:00.000Z" },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    r.clock.advance(2 * MIN);
    r.scheduler.tick();
    r.service.pause(s.id);
    await w.runOnce();
    expect(seen).toEqual([]);
  });

  it("the default notifier is a quiet no-op", async () => {
    await expect(
      NOOP_REMINDER_NOTIFIER.notify({ scheduleId: "s", plannedAt: "p", message: "m" }),
    ).resolves.toBeUndefined();
  });

  it("repeated dead letters pause the schedule at the threshold; a success resets the count", async () => {
    const r = rig();
    const failing: ReminderNotifier = { notify: () => Promise.reject(new Error("down")) };
    const w = worker(r, failing, true);
    const s = r.service.create({
      when: { kind: "interval", everyMinutes: 5 },
      message: "m",
      timezone: "UTC",
      catchUp: "run_once",
    });
    for (let i = 0; i < 3; i += 1) {
      r.clock.advance(5 * MIN);
      r.scheduler.tick();
      // Each reminder job has three attempts; drain until it is final.
      while (await w.runOnce()) {
        r.clock.advance(60 * MIN);
      }
    }
    expect(r.store.get(s.id)).toMatchObject({ enabled: false, pauseReason: "dead_letters" });
    r.clock.advance(60 * MIN);
    expect(r.scheduler.tick().enqueued).toBe(0);
  });
});

describe("review fixes", () => {
  const MS_DAY = 24 * 60 * MIN;
  const base = { message: "m", timezone: "UTC", catchUp: "run_once" } as const;

  it("a 3-year downtime with 50 cron schedules does a bounded number of parses and fires each once", async () => {
    const { cronParseCount } = await import("./next-run.js");
    const r = rig();
    const maxed = createScheduleService({ store: r.store, clock: r.clock, maxActive: 50 });
    for (let i = 0; i < 50; i += 1) {
      maxed.create({ ...base, when: { kind: "cron", cron: `${String(i % 60)} * * * *` } });
    }
    r.clock.advance(3 * 365 * MS_DAY);
    const before = cronParseCount();
    let enqueued = 0;
    for (let tick = 0; tick < 3; tick += 1) enqueued += r.scheduler.tick().enqueued;
    // Per schedule: the bounded walk (100) + a handful of jumps. Never thousands per schedule.
    expect(cronParseCount() - before).toBeLessThan(50 * 250);
    expect(enqueued).toBe(50);
    expect(jobs(r.database)).toBe(50);
    // At most 20 schedules are handled per tick.
    const second = rig();
    for (let i = 0; i < 50; i += 1) {
      createScheduleService({ store: second.store, clock: second.clock }).create({
        ...base,
        when: { kind: "interval", everyMinutes: 10 },
      });
    }
    second.clock.advance(60 * MIN);
    expect(second.scheduler.tick().enqueued).toBe(20);
  });

  it("the jump lands on the correct latest slot after a long gap", () => {
    const r = rig("2026-01-01T10:30:00.000Z");
    const s = r.service.create({ ...base, when: { kind: "cron", cron: "0 9 * * *" } });
    r.clock.advance(400 * MS_DAY + 5 * 60 * MIN);
    r.scheduler.tick();
    const planned = String(
      r.database.prepare("SELECT json_extract(payload,'$.plannedAt') AS p FROM jobs").get()?.["p"],
    );
    expect(planned.endsWith("T09:00:00.000Z")).toBe(true);
    expect(new Date(planned).getTime()).toBeLessThanOrEqual(r.clock.now().getTime());
    expect(new Date(r.store.get(s.id)?.nextRunAt ?? 0).getTime()).toBeGreaterThan(
      r.clock.now().getTime(),
    );
  });

  it("paused schedules do not count toward the cap, and resume resets the dead-letter counter", () => {
    const r = rig();
    const svc = createScheduleService({ store: r.store, clock: r.clock, maxActive: 1 });
    const a = svc.create({ ...base, when: { kind: "interval", everyMinutes: 10 } });
    svc.pause(a.id);
    const b = svc.create({ ...base, when: { kind: "interval", everyMinutes: 10 } });
    expect(() => svc.resume(a.id)).toThrow(expect.objectContaining({ code: "limit_reached" }));
    svc.pause(b.id);
    r.store.recordDeadLetter(a.id);
    r.store.recordDeadLetter(a.id);
    const resumed = svc.resume(a.id);
    expect(resumed).toMatchObject({ enabled: true, consecutiveDeadLetters: 0 });
  });

  it("a reminder job queued before pause and resume is skipped as stale", async () => {
    const r = rig();
    const seen: Reminder[] = [];
    const skips: string[] = [];
    const handlers = createJobHandlerRegistry();
    handlers.register(
      createReminderHandler({
        store: r.store,
        service: r.service,
        notifier: { notify: (x) => (seen.push(x), Promise.resolve()) },
        guard: createEffectGuard(r.database, { clock: r.clock }),
        onSkip: (code) => skips.push(code),
      }),
    );
    const w = createJobWorker({
      queue: r.queue,
      handlers,
      tools: { call: () => Promise.resolve({ status: "denied", reasonCode: "x" }) },
      workerId: "t",
    });
    const s = r.service.create({ ...base, when: { kind: "interval", everyMinutes: 10 } });
    r.clock.advance(10 * MIN);
    r.scheduler.tick();
    r.service.pause(s.id);
    r.clock.advance(MIN);
    r.service.resume(s.id);
    await w.runOnce();
    expect(seen).toEqual([]);
    expect(skips).toEqual(["stale_slot"]);
  });

  it("only canonical IANA names are accepted, case-sensitively", () => {
    const { service } = rig();
    for (const zone of ["+05:00", "EST5EDT", "europe/berlin", "GMT+2", ""]) {
      expect(() =>
        service.create({ ...base, timezone: zone, when: { kind: "cron", cron: "0 9 * * *" } }),
      ).toThrow(expect.objectContaining({ code: "invalid_timezone" }));
    }
    for (const zone of ["UTC", "Europe/Berlin", "Asia/Tokyo"]) {
      service.create({ ...base, timezone: zone, when: { kind: "cron", cron: "0 9 * * *" } });
    }
  });

  it("a one-off at most a day late still fires under skip; later than that is dropped", () => {
    const r = rig();
    const mk = (at: string) =>
      r.service.create({
        ...base,
        catchUp: "skip",
        when: { kind: "once", at },
      });
    const near = mk("2026-01-01T11:00:00.000Z");
    r.clock.advance(20 * 60 * MIN);
    expect(r.scheduler.tick().enqueued).toBe(1);
    expect(r.store.get(near.id)?.nextRunAt).toBeNull();
    const far = mk("2026-01-02T08:00:00.000Z");
    r.clock.advance(3 * MS_DAY);
    expect(r.scheduler.tick().enqueued).toBe(0);
    expect(r.store.get(far.id)?.nextRunAt).toBeNull();
  });

  it("refuses a one-off more than 5 years ahead", () => {
    const { service } = rig();
    expect(() =>
      service.create({ ...base, when: { kind: "once", at: "2032-01-01T00:00:00.000Z" } }),
    ).toThrow(expect.objectContaining({ code: "run_at_too_far" }));
  });
});
