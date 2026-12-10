import { describe, expect, it } from "vitest";
import { waitUntil } from "../sse/sse.test-support.js";
import { useApiHarness } from "./api-test-harness.js";
import type { ApiHarness } from "./api-test-harness.js";

const start = useApiHarness();
const BASE = "/api/v1/notifications";
const bodies = (labels: string[]): string[] => labels.map((l) => `A reminder fired (${l}).`);

interface Listed {
  items: {
    id: string;
    seq: number;
    read: boolean;
    occurrences: number;
    kind: string;
    title: string;
    body: string;
  }[];
  unreadCount: number;
  hasMore: boolean;
}

async function listed(harness: ApiHarness, query = ""): Promise<Listed> {
  const response = await harness.request("GET", `${BASE}${query}`);
  expect(response.status).toBe(200);
  return response.body as Listed;
}

describe("notification HTTP API", () => {
  it("lists newest first with an unread count, pages by `before`, and filters unread", async () => {
    const harness = await start();
    const { service } = harness.notifications;
    for (const n of [1, 2, 3]) service.notifyReminder(`r${String(n)}`);

    const first = await listed(harness, "?limit=2");
    expect(first.items.map((item) => item.body)).toEqual(bodies(["r3", "r2"]));
    expect(first.hasMore).toBe(true);
    expect(first.unreadCount).toBe(3);

    const second = await listed(harness, `?limit=2&before=${String(first.items[1]?.seq)}`);
    expect(second.items.map((item) => item.body)).toEqual(bodies(["r1"]));
    expect(second.hasMore).toBe(false);

    const marked = await harness.json("POST", `${BASE}/${first.items[0]?.id ?? ""}/read`);
    expect(marked.status).toBe(200);
    expect((marked.body as { unreadCount: number }).unreadCount).toBe(2);
    expect((await listed(harness, "?unread=true")).items).toHaveLength(2);
  });

  it("marks one as read twice (idempotent), all as read, and answers 404 for an unknown id", async () => {
    const harness = await start();
    harness.notifications.service.notifyReminder("a");
    harness.notifications.service.notifyReminder("b");
    const [newest] = (await listed(harness)).items;
    const path = `${BASE}/${newest?.id ?? ""}/read`;
    expect((await harness.json("POST", path)).status).toBe(200);
    expect((await harness.json("POST", path)).status).toBe(200);

    const all = await harness.json("POST", `${BASE}/read-all`);
    expect(all.body).toEqual({ updated: 1, unreadCount: 0 });

    const missing = await harness.json("POST", `${BASE}/ntf_missing/read`);
    expect(missing.status).toBe(404);
    expect(JSON.stringify(missing.body)).not.toContain("ntf_missing");
  });

  it("rejects bad queries and ids with a 400 and never echoes them", async () => {
    const harness = await start();
    for (const query of ["?limit=0", "?limit=101", "?before=abc", "?unread=maybe", "?extra=1"]) {
      expect((await harness.request("GET", `${BASE}${query}`)).status, query).toBe(400);
    }
    const bad = await harness.json("POST", `${BASE}/not-an-id-SECRET/read`);
    expect(bad.status).toBe(400);
    expect(bad.text).not.toContain("SECRET");
  });

  it("has no route that creates, edits or deletes a notification", async () => {
    const harness = await start();
    harness.notifications.service.notifyReminder("a");
    const id = (await listed(harness)).items[0]?.id ?? "";
    for (const [method, path] of [
      ["POST", BASE],
      ["PUT", `${BASE}/${id}`],
      ["PATCH", `${BASE}/${id}`],
      ["DELETE", `${BASE}/${id}`],
      ["DELETE", BASE],
    ] as const) {
      expect([404, 405], `${method} ${path}`).toContain(
        (await harness.json(method, path, {})).status,
      );
    }
    expect((await listed(harness)).items).toHaveLength(1);
  });

  it("collapses a flood of identical failures into one list entry with a count", async () => {
    const harness = await start();
    for (let i = 0; i < 25; i += 1) {
      harness.notifications.service.notifyJobFailed({ jobId: "job_1", type: "sync", attempts: 3 });
    }
    const page = await listed(harness);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.occurrences).toBe(25);
    expect(page.unreadCount).toBe(1);
  });

  it("a fired reminder reaches the list and the live stream", async () => {
    const harness = await start();
    const stream = harness.openNotificationStream();
    const head = await stream.head;
    expect(head.status).toBe(200);
    expect(String(head.headers["content-type"])).toContain("text/event-stream");
    await waitUntil(() => stream.text().includes("retry:"));

    harness.notifications.service.notifyReminder("sched_dentist", "/c/conv_1");
    await waitUntil(() => stream.text().includes("event: notification"));
    const data = stream
      .text()
      .split("\n")
      .find((line) => line.startsWith("data: "));
    expect(JSON.parse((data ?? "").slice(6))).toMatchObject({
      change: "created",
      unreadCount: 1,
      notification: {
        kind: "reminder",
        title: "Reminder",
        body: "A reminder fired (sched_dentist).",
        link: "/c/conv_1",
        read: false,
      },
    });
    expect((await listed(harness)).items[0]?.title).toBe("Reminder");
    stream.abort();
  });

  it("a repeat arrives on the stream as an update of the same record", async () => {
    const harness = await start();
    const stream = harness.openNotificationStream();
    await stream.head;
    await waitUntil(() => stream.text().includes("retry:"));
    harness.notifications.service.notifyReminder("same");
    harness.notifications.service.notifyReminder("same");
    await waitUntil(() => stream.text().split("event: notification").length === 3);
    expect(stream.text()).toContain('"change":"updated"');
    expect(stream.text()).toContain('"occurrences":2');
    stream.abort();
  });

  it("a stream frame cannot be forged by notification text (line breaks never survive)", async () => {
    const harness = await start();
    const stream = harness.openNotificationStream();
    await stream.head;
    await waitUntil(() => stream.text().includes("retry:"));
    harness.notifications.service.notifyReminder("hi\n\nevent: evil\ndata: {}");
    await waitUntil(() => stream.text().includes("event: notification"));
    const lines = stream.text().split("\n");
    expect(lines.some((line) => line.startsWith("event: evil"))).toBe(false);
    expect(lines.filter((line) => line.startsWith("event: "))).toEqual(["event: notification"]);
    stream.abort();
  });

  it("takes a slot of the shared stream registry and gives it back on close", async () => {
    const harness = await start({ maxSseConnections: 1 });
    const first = harness.openNotificationStream();
    await first.head;
    const second = harness.openNotificationStream();
    expect((await second.head).status).toBe(503);
    first.abort();
    await waitUntil(() => harness.registry.size === 0);
    const third = harness.openNotificationStream();
    expect((await third.head).status).toBe(200);
    third.abort();
  });

  it("sends heartbeats on the stream", async () => {
    const harness = await start();
    const stream = harness.openNotificationStream();
    await stream.head;
    await waitUntil(() => stream.text().includes("retry:"));
    harness.scheduler.tick();
    await waitUntil(() => stream.text().includes(": ping"));
    stream.abort();
  });
});
