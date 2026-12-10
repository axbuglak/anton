import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { SqliteDatabase } from "@anton/database";
import { createTestClock, openTestQueue } from "../testing/test-support.js";
import { createEventDispatcher, type EventDispatcher } from "./event-dispatcher.js";
import { defineEvent, EventDispatchError, type HandlerContext } from "./event.js";

const jobKeys = (db: SqliteDatabase) =>
  db
    .prepare("SELECT idempotency_key FROM jobs")
    .all()
    .map((r) => String(r["idempotency_key"]));

const hook = defineEvent({
  type: "webhook.received",
  category: "external",
  payload: z.object({ text: z.string() }),
});
const tick = defineEvent({ type: "clock.tick", category: "internal", payload: z.object({}) });
const T = "2026-01-01T00:00:00.000Z";
const ev = (id: string, type = "webhook.received", payload: unknown = { text: "x" }) => ({
  id,
  type,
  occurredAt: T,
  payload,
});

const opened: SqliteDatabase[] = [];
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  extra: {
    maxRows?: number;
    maxAgeMs?: number;
    timeoutMs?: number;
    maxPending?: number;
    maxNewPerMinute?: number;
    pruneEveryInserts?: number;
  } = {},
) {
  const clock = createTestClock();
  const { db, queue } = openTestQueue(":memory:", clock);
  opened.push(db);
  const failures: unknown[] = [];
  const dispatcher: EventDispatcher = createEventDispatcher({
    database: db,
    queue,
    clock,
    definitions: [hook, tick],
    onHandlerError: (f) => failures.push(f),
    ...(extra.maxRows === undefined ? {} : { dedupeMaxRows: extra.maxRows }),
    ...(extra.maxAgeMs === undefined ? {} : { dedupeMaxAgeMs: extra.maxAgeMs }),
    ...(extra.maxPending === undefined ? {} : { maxPendingPerType: extra.maxPending }),
    ...(extra.maxNewPerMinute === undefined
      ? {}
      : { maxNewExternalPerMinute: extra.maxNewPerMinute }),
    ...(extra.pruneEveryInserts === undefined
      ? {}
      : { pruneEveryInserts: extra.pruneEveryInserts }),
    ...(extra.timeoutMs === undefined ? {} : { handlerTimeoutMs: extra.timeoutMs }),
  });
  return { db, queue, clock, dispatcher, failures };
}

describe("event dispatcher", () => {
  it("keeps dispatch order per type, handlers in subscription order", async () => {
    const { dispatcher } = setup();
    const seen: string[] = [];
    dispatcher.subscribe("clock.tick", async (e) => {
      await Promise.resolve();
      seen.push(`a:${e.id}`);
    });
    dispatcher.subscribe("clock.tick", (e) => {
      seen.push(`b:${e.id}`);
    });
    await Promise.all([
      dispatcher.dispatch(ev("1", "clock.tick", {})),
      dispatcher.dispatch(ev("2", "clock.tick", {})),
    ]);
    expect(seen).toEqual(["a:1", "b:1", "a:2", "b:2"]);
  });

  it("drops a duplicate external event but not an internal repeat", async () => {
    const { dispatcher } = setup();
    let n = 0;
    dispatcher.subscribe("webhook.received", () => {
      n += 1;
    });
    dispatcher.subscribe("clock.tick", () => {
      n += 10;
    });
    expect((await dispatcher.dispatch(ev("e1"))).status).toBe("dispatched");
    expect((await dispatcher.dispatch(ev("e1"))).status).toBe("duplicate");
    await dispatcher.dispatch(ev("t1", "clock.tick", {}));
    await dispatcher.dispatch(ev("t1", "clock.tick", {}));
    expect(n).toBe(21);
  });

  it("isolates a throwing handler and reports only ids and a code", async () => {
    const { dispatcher, failures } = setup();
    const ran: string[] = [];
    dispatcher.subscribe("webhook.received", () => {
      throw new Error("SECRET-PAYLOAD");
    });
    dispatcher.subscribe("webhook.received", () => {
      ran.push("ok");
    });
    const result = await dispatcher.dispatch(ev("e1"));
    expect(ran).toEqual(["ok"]);
    expect(result).toMatchObject({ handled: 1, failed: 1 });
    expect(failures).toEqual([{ eventId: "e1", type: "webhook.received", code: "handler_failed" }]);
    expect(JSON.stringify(failures)).not.toContain("SECRET");
  });

  it("does not wait for a handler that never finishes", async () => {
    vi.useFakeTimers();
    const { dispatcher, failures } = setup({ timeoutMs: 50 });
    const ran: string[] = [];
    dispatcher.subscribe("clock.tick", () => new Promise<void>(() => undefined));
    dispatcher.subscribe("clock.tick", () => {
      ran.push("next");
    });
    const pending = dispatcher.dispatch(ev("1", "clock.tick", {}));
    await vi.advanceTimersByTimeAsync(60);
    await pending;
    expect(ran).toEqual(["next"]);
    expect(failures).toMatchObject([{ code: "handler_timeout" }]);
  });

  it("stops calling a handler after unsubscribe", async () => {
    const { dispatcher } = setup();
    let n = 0;
    const off = dispatcher.subscribe("clock.tick", () => {
      n += 1;
    });
    await dispatcher.dispatch(ev("1", "clock.tick", {}));
    off();
    await dispatcher.dispatch(ev("2", "clock.tick", {}));
    expect(n).toBe(1);
  });

  it("rejects unknown types, bad envelopes and bad payloads with a closed code", async () => {
    const { dispatcher } = setup();
    await expect(dispatcher.dispatch(ev("1", "nope"))).rejects.toMatchObject({
      code: "unknown_event_type",
    });
    await expect(
      dispatcher.dispatch(ev("1", "webhook.received", { text: 5 })),
    ).rejects.toBeInstanceOf(EventDispatchError);
    await expect(dispatcher.dispatch({ id: "" })).rejects.toMatchObject({ code: "invalid_event" });
    expect(() => dispatcher.subscribe("nope", () => undefined)).toThrow(EventDispatchError);
  });

  it("queues slow work with an event-scoped key, once even if a delivery repeats", async () => {
    const { dispatcher, queue, db } = setup();
    dispatcher.subscribe("clock.tick", (_e, ctx: HandlerContext) => {
      ctx.enqueue({ type: "summarize", payload: { n: 1 }, key: "a" });
    });
    await dispatcher.dispatch(ev("1", "clock.tick", {}));
    await dispatcher.dispatch(ev("1", "clock.tick", {}));
    const rows = db.prepare("SELECT id, idempotency_key FROM jobs").all();
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.["idempotency_key"])).toMatch(/^evt:[0-9a-f]{32}$/);
    expect(queue.get(String(rows[0]?.["id"]))?.status).toBe("queued");
  });

  it("bounds the dedupe table by count and by age", async () => {
    const { dispatcher, db, clock } = setup({ maxRows: 3, maxAgeMs: 1000, pruneEveryInserts: 1 });
    for (let i = 0; i < 6; i += 1) {
      clock.advance(1);
      await dispatcher.dispatch({ ...ev(`e${String(i)}`), occurredAt: clock.now().toISOString() });
    }
    const ids = db.prepare("SELECT event_id FROM event_dedupe ORDER BY seen_at").all();
    expect(ids.map((r) => r["event_id"])).toEqual(["e3", "e4", "e5"]);
    clock.advance(5000);
    await dispatcher.dispatch({ ...ev("late"), occurredAt: clock.now().toISOString() });
    expect(db.prepare("SELECT count(*) AS c FROM event_dedupe").get()?.["c"]).toBe(1);
  });

  it("stores no payload", async () => {
    const { dispatcher, db } = setup();
    await dispatcher.dispatch(ev("e1", "webhook.received", { text: "SECRET-PAYLOAD" }));
    expect(JSON.stringify(db.prepare("SELECT * FROM event_dedupe").all())).not.toContain("SECRET");
  });

  it("remembers seen external ids across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-events-"));
    dirs.push(dir);
    const path = join(dir, "t.db");
    const clock = createTestClock();
    const make = () => {
      const { db, queue } = openTestQueue(path, clock);
      opened.push(db);
      return { db, d: createEventDispatcher({ database: db, queue, clock, definitions: [hook] }) };
    };
    const first = make();
    expect((await first.d.dispatch(ev("e1"))).status).toBe("dispatched");
    first.db.close();
    const second = make();
    expect((await second.d.dispatch(ev("e1"))).status).toBe("duplicate");
  });
});

describe("event dispatcher hardening", () => {
  const fresh = (clock: { now(): Date }, id: string) => ({
    ...ev(id),
    occurredAt: clock.now().toISOString(),
  });

  it("keys dedupe by type and id", async () => {
    const { dispatcher } = setup();
    expect((await dispatcher.dispatch(ev("same"))).status).toBe("dispatched");
    expect((await dispatcher.dispatch(ev("same", "clock.tick", {}))).status).toBe("dispatched");
  });

  it("rejects external events older than the window or far in the future", async () => {
    const { dispatcher, clock } = setup({ maxAgeMs: 1000 });
    clock.advance(5000);
    await expect(dispatcher.dispatch(ev("old"))).rejects.toMatchObject({ code: "event_too_old" });
    const future = new Date(clock.now().getTime() + 3_600_000).toISOString();
    await expect(dispatcher.dispatch({ ...ev("f"), occurredAt: future })).rejects.toMatchObject({
      code: "event_in_future",
    });
    expect((await dispatcher.dispatch(fresh(clock, "ok"))).status).toBe("dispatched");
  });

  it("refuses the third new id in a minute with a closed code", async () => {
    const { dispatcher, clock } = setup({ maxNewPerMinute: 2 });
    await dispatcher.dispatch(fresh(clock, "a"));
    await dispatcher.dispatch(fresh(clock, "b"));
    expect((await dispatcher.dispatch(fresh(clock, "a"))).status).toBe("duplicate");
    const third = await dispatcher.dispatch(fresh(clock, "c")).catch((e: unknown) => e);
    expect(third).toMatchObject({ code: "rate_limited" });
    clock.advance(61_000);
    expect((await dispatcher.dispatch(fresh(clock, "c"))).status).toBe("dispatched");
  });

  it("does not prune on duplicates and prunes every N real inserts", async () => {
    const { dispatcher, db, clock } = setup({ maxRows: 1, pruneEveryInserts: 3 });
    await dispatcher.dispatch(fresh(clock, "a"));
    await dispatcher.dispatch(fresh(clock, "b"));
    await dispatcher.dispatch(fresh(clock, "b"));
    expect(db.prepare("SELECT count(*) AS c FROM event_dedupe").get()?.["c"]).toBe(2);
    await dispatcher.dispatch(fresh(clock, "c"));
    expect(db.prepare("SELECT count(*) AS c FROM event_dedupe").get()?.["c"]).toBe(1);
  });

  it("builds job keys that cannot collide, and refuses unsafe keys", async () => {
    const { dispatcher, db } = setup();
    dispatcher.subscribe("clock.tick", (e, ctx) => {
      ctx.enqueue({ type: "w", payload: {}, key: e.id === "X:k" ? "j" : "k-j" });
    });
    await dispatcher.dispatch(ev("X:k", "clock.tick", {}));
    await dispatcher.dispatch(ev("X", "clock.tick", {}));
    expect(new Set(jobKeys(db)).size).toBe(2);
    let error: unknown;
    dispatcher.subscribe("webhook.received", (_e, ctx) => {
      try {
        ctx.enqueue({ type: "w", payload: {}, key: "a:b" });
      } catch (e) {
        error = e;
      }
    });
    await dispatcher.dispatch(ev("h1"));
    expect(error).toMatchObject({ code: "invalid_job_key" });
  });

  it("throws from ctx.enqueue once the handler timed out", async () => {
    vi.useFakeTimers();
    const { dispatcher, db } = setup({ timeoutMs: 10 });
    let late: (() => void) | undefined;
    let error: unknown;
    dispatcher.subscribe(
      "clock.tick",
      (_e, ctx) =>
        new Promise<void>((resolve) => {
          late = () => {
            try {
              ctx.enqueue({ type: "w", payload: {}, key: "k" });
            } catch (e) {
              error = e;
            }
            resolve();
          };
        }),
    );
    const p = dispatcher.dispatch(ev("1", "clock.tick", {}));
    await vi.advanceTimersByTimeAsync(20);
    await p;
    late?.();
    expect(error).toMatchObject({ code: "handler_expired" });
    expect(jobKeys(db)).toEqual([]);
  });

  it("bounds the pending depth per type with queue_full", async () => {
    const { dispatcher } = setup({ maxPending: 2 });
    let release: (() => void) | undefined;
    dispatcher.subscribe(
      "clock.tick",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const a = dispatcher.dispatch(ev("1", "clock.tick", {}));
    const b = dispatcher.dispatch(ev("2", "clock.tick", {}));
    await expect(dispatcher.dispatch(ev("3", "clock.tick", {}))).rejects.toMatchObject({
      code: "queue_full",
    });
    release?.();
    await a;
    release?.();
    await b;
    expect((await dispatcher.dispatch(ev("4", "clock.tick", {}))).status).toBe("dispatched");
  });

  it("refuses dispatch of the same type from inside its handler", async () => {
    const { dispatcher } = setup();
    let error: unknown;
    dispatcher.subscribe("clock.tick", async () => {
      await dispatcher.dispatch(ev("inner", "clock.tick", {})).catch((e: unknown) => {
        error = e;
      });
    });
    await dispatcher.dispatch(ev("outer", "clock.tick", {}));
    expect(error).toMatchObject({ code: "reentrant_dispatch" });
  });

  it("restricts event id characters", async () => {
    const { dispatcher } = setup();
    await expect(dispatcher.dispatch(ev("bad id\n"))).rejects.toMatchObject({
      code: "invalid_event",
    });
    await expect(dispatcher.dispatch(ev("ok.id:1-a_B"))).resolves.toMatchObject({
      status: "dispatched",
    });
  });
});
