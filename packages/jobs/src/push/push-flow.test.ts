import { createECDH, randomBytes } from "node:crypto";
import {
  createSqliteAuthStore,
  migrateDatabase,
  openDatabase,
  type SqliteDatabase,
} from "@anton/database";
import type { Notification } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { createEffectGuard } from "../idempotency.js";
import { createSqliteJobQueue } from "../sqlite-job-queue.js";
import { PermanentError, TransientError } from "../retry-policy.js";
import { createNotificationService } from "../notifications/notification-service.js";
import { createSqliteNotificationStore } from "../notifications/sqlite-notification-store.js";
import { parseQuietHours } from "../notifications/quiet-hours.js";
import { createTestClock, createTestIds } from "../testing/test-support.js";
import { createPushChannel } from "./push-channel.js";
import { PUSH_PHRASES } from "./push-payload.js";
import { createPushHandler } from "./push-handler.js";
import type { PushSendResult, PushSender, PushTarget } from "./push-sender.js";
import { createSqlitePushSubscriptionStore } from "./push-subscription-store.js";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

function keys(): { p256dh: string; auth: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

class FakePushService implements PushSender {
  readonly sent: { target: PushTarget; payload: string; topic: string }[] = [];
  next: PushSendResult = { status: "sent" };
  send(target: PushTarget, payload: string, options: { topic: string }): Promise<PushSendResult> {
    this.sent.push({ target, payload, topic: options.topic });
    return Promise.resolve(this.next);
  }
}

function setup(options: { quietHours?: string } = {}) {
  const db = openDatabase({ path: ":memory:" });
  opened.push(db);
  migrateDatabase(db);
  const clock = createTestClock("2026-01-01T12:00:00.000Z");
  const ids = createTestIds();
  const queue = createSqliteJobQueue(db, { clock, ids });
  const store = createSqlitePushSubscriptionStore(db, { clock, ids, max: 3 });
  const channel = createPushChannel({ store, enqueue: (input) => queue.enqueue(input) });
  const service = createNotificationService({
    store: createSqliteNotificationStore(db),
    clock,
    ids,
    channels: [channel],
    ...(options.quietHours === undefined
      ? {}
      : { quietHours: parseQuietHours(options.quietHours, "UTC") }),
  });
  const auth = createSqliteAuthStore(db, { clock, ids });
  const session = (label: string) =>
    auth.createSession({
      tokenHash: randomBytes(32).toString("hex"),
      kind: "web",
      label,
      expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString(),
    });
  const subscribe = (sessionId: string | null, host = "fcm.googleapis.com") =>
    store.add({
      sessionId,
      endpoint: `https://${host}/send/${randomBytes(6).toString("hex")}`,
      ...keys(),
    });
  return { db, clock, ids, queue, store, service, auth, session, subscribe };
}

function queued(db: SqliteDatabase) {
  return db
    .prepare("SELECT payload, idempotency_key, replay_safe FROM jobs WHERE type = 'push.deliver'")
    .all();
}

describe("subscription store", () => {
  it("caps devices, refreshes the same endpoint without counting it, and ends with a revoked session", () => {
    const t = setup();
    const a = t.session("phone");
    const b = t.session("laptop");
    const first = t.subscribe(a.id);
    expect(first.status).toBe("created");
    t.subscribe(b.id);
    t.subscribe(b.id);
    // Three devices exist (cap 3 per session here): a fourth for A is refused.
    t.subscribe(a.id);
    t.subscribe(a.id);
    expect(t.subscribe(a.id).status).toBe("limit_reached");
    if (first.status === "limit_reached" || first.status === "in_use")
      throw new Error("unreachable");
    // Same endpoint again: an update, not a new device, even at the cap.
    const again = t.store.add({ sessionId: a.id, endpoint: first.record.endpoint, ...keys() });
    expect(again.status).toBe("updated");
    expect(t.store.listActive()).toHaveLength(5);
    // Revoking session B removes its devices in the same statement (trigger).
    t.auth.revoke(b.id);
    expect(t.store.listActive()).toHaveLength(3);
    expect(t.store.get(first.record.id)).not.toBeNull();
    expect(
      t.db.prepare("SELECT count(*) AS n FROM push_subscriptions WHERE session_id = ?").get(b.id),
    ).toEqual({ n: 0 });
  });

  it("revokeAll and an expired or idle session remove devices from delivery", () => {
    const t = setup();
    const s = t.session("phone");
    t.subscribe(s.id);
    t.clock.advance(31 * 86_400_000);
    expect(t.store.listActive()).toHaveLength(0);
    expect(t.store.pruneInactive()).toBe(1);
    const s2 = t.session("again");
    t.subscribe(s2.id);
    t.auth.revokeAll();
    expect(t.store.listActive()).toHaveLength(0);
  });
});

describe("push channel through the notification service", () => {
  it("enqueues one job per device with ids only and an idempotency key", () => {
    const t = setup();
    const s = t.session("phone");
    t.subscribe(s.id);
    t.subscribe(s.id);
    t.service.notifyApprovalNeeded({ approvalId: "apr_1", toolId: "obsidian.create" });
    const rows = queued(t.db) as {
      payload: string;
      idempotency_key: string;
      replay_safe: number;
    }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as Record<string, string>;
      expect(Object.keys(payload).sort()).toEqual(["kind", "notificationId", "subscriptionId"]);
      expect(row.idempotency_key).toMatch(/^push:psb_.+:ntf_/);
      // No notification text and no tool name in the queue.
      expect(row.payload).not.toMatch(/Approval needed|obsidian|apr_1/);
    }
  });

  it("is held back during quiet hours and for a collapsed repeat", () => {
    const quiet = setup({ quietHours: "11:00-13:00" });
    quiet.subscribe(quiet.session("phone").id);
    quiet.service.notifyReminder("sched_a");
    expect(queued(quiet.db)).toHaveLength(0);

    const t = setup();
    t.subscribe(t.session("phone").id);
    t.service.notifyReminder("sched_a");
    t.service.notifyReminder("sched_a");
    expect(queued(t.db)).toHaveLength(1);
  });

  it("a failing enqueue is reported as a class name only and does not lose the record", () => {
    const t = setup();
    t.subscribe(t.session("phone").id);
    const failures: unknown[] = [];
    const service = createNotificationService({
      store: createSqliteNotificationStore(t.db),
      clock: t.clock,
      ids: t.ids,
      channels: [
        createPushChannel({
          store: t.store,
          enqueue: () => {
            throw new Error("secret detail");
          },
        }),
      ],
      onChannelFailure: (f) => failures.push(f),
    });
    expect(service.notifyReminder("sched_b")).toBe("created");
    expect(JSON.stringify(failures)).not.toContain("secret");
    expect(service.unreadCount()).toBe(1);
  });
});

describe("push.deliver handler", () => {
  function handlerSetup() {
    const t = setup();
    const sender = new FakePushService();
    const handler = createPushHandler({
      store: t.store,
      sender,
      guard: createEffectGuard(t.db, { clock: t.clock }),
    });
    const run = async (
      kind: Notification["kind"],
      subscriptionId: string,
      notificationId = "ntf_T00000001",
    ) => {
      const enqueued = t.queue.enqueue({
        type: "push.deliver",
        payload: { subscriptionId, notificationId, kind },
        idempotencyKey: `push:${subscriptionId}:${notificationId}`,
      });
      const parsed = handler.payloadSchema.parse(enqueued.job.payload);
      return handler.run(parsed, {
        job: enqueued.job,
        signal: new AbortController().signal,
        tools: { call: () => Promise.resolve({ status: "denied", reasonCode: "x" }) },
      });
    };
    return { ...t, sender, run };
  }

  it("sends the fixed payload only and records the success", async () => {
    const t = handlerSetup();
    const created = t.subscribe(t.session("phone").id);
    if (created.status === "limit_reached" || created.status === "in_use")
      throw new Error("unreachable");
    await t.run("approval_needed", created.record.id, "ntf_ABC");
    expect(t.sender.sent).toHaveLength(1);
    expect(JSON.parse(t.sender.sent[0]?.payload ?? "")).toEqual({
      kind: "approval_needed",
      id: "ntf_ABC",
      ...PUSH_PHRASES.approval_needed,
    });
    expect(t.store.get(created.record.id)?.lastSuccessAt).not.toBeNull();
  });

  it("a 410 removes the dead subscription and fails permanently", async () => {
    const t = handlerSetup();
    const created = t.subscribe(t.session("phone").id);
    if (created.status === "limit_reached" || created.status === "in_use")
      throw new Error("unreachable");
    t.sender.next = { status: "gone" };
    await expect(t.run("reminder", created.record.id)).rejects.toBeInstanceOf(PermanentError);
    expect(t.store.get(created.record.id)).toBeNull();
  });

  it("429, 5xx and network errors are transient (retried by the queue) and keep the device", async () => {
    const t = handlerSetup();
    const created = t.subscribe(t.session("phone").id);
    if (created.status === "limit_reached" || created.status === "in_use")
      throw new Error("unreachable");
    t.sender.next = { status: "transient", code: "push_http_503" };
    await expect(t.run("reminder", created.record.id)).rejects.toBeInstanceOf(TransientError);
    expect(t.store.get(created.record.id)).not.toBeNull();
    t.sender.next = { status: "rejected", code: "push_http_400" };
    await expect(t.run("reminder", created.record.id, "ntf_T00000002")).rejects.toBeInstanceOf(
      PermanentError,
    );
    expect(t.store.get(created.record.id)).not.toBeNull();
  });

  it("does not send to a device whose session was revoked while the job waited", async () => {
    const t = handlerSetup();
    const s = t.session("phone");
    const created = t.subscribe(s.id);
    if (created.status === "limit_reached" || created.status === "in_use")
      throw new Error("unreachable");
    t.auth.revoke(s.id);
    await t.run("reminder", created.record.id);
    expect(t.sender.sent).toHaveLength(0);
  });

  it("does not send the same job twice (effect guard)", async () => {
    const t = handlerSetup();
    const created = t.subscribe(t.session("phone").id);
    if (created.status === "limit_reached" || created.status === "in_use")
      throw new Error("unreachable");
    await t.run("reminder", created.record.id);
    await t.run("reminder", created.record.id);
    expect(t.sender.sent).toHaveLength(1);
  });

  it("rejects a job payload that carries extra fields (text cannot ride along)", () => {
    const t = handlerSetup();
    const handler = createPushHandler({
      store: t.store,
      sender: t.sender,
      guard: createEffectGuard(t.db, { clock: t.clock }),
    });
    expect(
      handler.payloadSchema.safeParse({
        subscriptionId: "psb_1",
        notificationId: "ntf_1",
        kind: "reminder",
        body: "private",
      }).success,
    ).toBe(false);
  });
});

describe("ownership and caps", () => {
  it("another session cannot take over a known endpoint, unless the owner ended", () => {
    const t = setup();
    const a = t.session("a");
    const b = t.session("b");
    const first = t.subscribe(a.id);
    if (first.status === "limit_reached" || first.status === "in_use") throw new Error("x");
    const mine = { endpoint: first.record.endpoint, ...keys() };
    expect(t.store.add({ sessionId: b.id, ...mine }).status).toBe("in_use");
    expect(t.store.get(first.record.id)?.sessionId).toBe(a.id);
    expect(t.store.get(first.record.id)?.p256dh).toBe(first.record.p256dh);
    t.auth.revoke(a.id);
    // The trigger removed it with the session, so b registers it fresh.
    expect(t.store.add({ sessionId: b.id, ...mine }).status).toBe("created");
    // An expired (not revoked) owner may be replaced too.
    const c = t.session("c");
    const second = t.subscribe(c.id);
    if (second.status === "limit_reached" || second.status === "in_use") throw new Error("x");
    t.clock.advance(31 * 86_400_000);
    const d = t.session("d");
    expect(
      t.store.add({ sessionId: d.id, endpoint: second.record.endpoint, ...keys() }).status,
    ).toBe("updated");
  });

  it("the cap is per session, with a global safety cap", () => {
    const db = openDatabase({ path: ":memory:" });
    opened.push(db);
    migrateDatabase(db);
    const clock = createTestClock("2026-01-01T12:00:00.000Z");
    const ids = createTestIds();
    const store = createSqlitePushSubscriptionStore(db, { clock, ids, max: 2, maxTotal: 3 });
    const auth = createSqliteAuthStore(db, { clock, ids });
    const mk = () =>
      auth.createSession({
        tokenHash: randomBytes(32).toString("hex"),
        kind: "web",
        label: "s",
        expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString(),
      });
    const a = mk();
    const b = mk();
    const add = (sessionId: string, n: number) =>
      store.add({ sessionId, endpoint: `https://fcm.googleapis.com/send/${String(n)}`, ...keys() })
        .status;
    expect(add(a.id, 1)).toBe("created");
    expect(add(a.id, 2)).toBe("created");
    expect(add(a.id, 3)).toBe("limit_reached");
    expect(add(b.id, 4)).toBe("created");
    expect(add(b.id, 5)).toBe("limit_reached");
  });
});
