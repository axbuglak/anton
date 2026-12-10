import type { NotificationDto } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { ApiError, StreamAbandonedError, StreamProtocolError } from "../errors.js";
import {
  createDeps,
  createFakeClock,
  createScriptedBody,
  createScriptedFetch,
  errorBody,
  streamReply,
} from "./fixtures.js";
import type { Reply, ScriptedBody } from "./fixtures.js";
import { streamNotifications } from "./notifications.js";

const NOTIFICATION: NotificationDto = {
  id: "ntf_01ABC",
  seq: 1,
  kind: "reminder",
  title: "Stretch",
  body: "",
  link: null,
  occurrences: 1,
  createdAt: "2026-01-02T03:04:05.678Z",
  updatedAt: "2026-01-02T03:04:05.678Z",
  read: false,
};

function frameOf(change: "created" | "updated", unreadCount = 1): string {
  const data = JSON.stringify({ change, notification: NOTIFICATION, unreadCount });
  return `event: notification\ndata: ${data}\n\n`;
}

function setup(replies: readonly Reply[]) {
  const clock = createFakeClock();
  const scripted = createScriptedFetch(replies);
  return { clock, scripted, deps: createDeps(scripted, clock) };
}

function bodyWith(...chunks: string[]): ScriptedBody {
  const body = createScriptedBody();
  for (const chunk of chunks) body.push(chunk);
  return body;
}

describe("streamNotifications", () => {
  it("yields events, ignores comments and other event names, and sends no Last-Event-ID", async () => {
    const body = bodyWith(
      "retry: 3000\n\n",
      ": ping\n\n",
      "event: other\ndata: {}\n\n",
      frameOf("created"),
    );
    const { deps, scripted } = setup([streamReply(body)]);
    const controller = new AbortController();
    const stream = streamNotifications(deps, { signal: controller.signal });
    const first = await stream.next();
    expect(first.value).toMatchObject({ change: "created", unreadCount: 1 });
    expect(scripted.requests[0]?.url).toBe("http://anton.test/api/v1/notifications/stream");
    expect(scripted.requests[0]?.headers.get("last-event-id")).toBeNull();
    controller.abort();
    await expect(stream.next()).rejects.toBeDefined();
    expect(body.cancelled()).toBe(true);
  });

  it("reconnects after a drop with backoff, reports it, and keeps yielding", async () => {
    const first = bodyWith(frameOf("created"));
    const second = bodyWith(frameOf("updated", 2));
    const { deps, clock } = setup([streamReply(first), streamReply(second)]);
    const reconnects: number[] = [];
    const controller = new AbortController();
    const stream = streamNotifications(deps, {
      signal: controller.signal,
      onReconnect: (info) => reconnects.push(info.attempt),
    });
    expect((await stream.next()).value).toMatchObject({ change: "created" });
    const next = stream.next();
    first.close();
    // With random() = 0.5 the first failure waits 0.5 * 500 ms.
    await clock.fireWhenSet(250);
    expect((await next).value).toMatchObject({ change: "updated", unreadCount: 2 });
    expect(reconnects).toEqual([1]);
    controller.abort();
    await expect(stream.next()).rejects.toBeDefined();
  });

  it("a malformed event is a protocol error that never echoes the data", async () => {
    const body = bodyWith('event: notification\ndata: {"secret":"SECRET-TEXT"}\n\n');
    const { deps } = setup([streamReply(body)]);
    const error = await streamNotifications(deps)
      .next()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StreamProtocolError);
    expect((error as Error).message).not.toContain("SECRET");
  });

  it("stops at once on a 401 instead of retrying", async () => {
    const { deps, scripted } = setup([
      { kind: "error", status: 401, body: errorBody("unauthorized") },
    ]);
    const error = await streamNotifications(deps)
      .next()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(scripted.requests).toHaveLength(1);
  });

  it("gives up with StreamAbandonedError after repeated failures", async () => {
    const replies: Reply[] = Array.from({ length: 8 }, () => ({
      kind: "throw" as const,
      error: new Error("down"),
    }));
    const { deps, clock } = setup(replies);
    const stream = streamNotifications(deps);
    const result = stream.next().catch((e: unknown) => e);
    for (const delayMs of [250, 500, 1000, 2000, 4000, 7500, 7500]) {
      await clock.fireWhenSet(delayMs);
    }
    expect(await result).toBeInstanceOf(StreamAbandonedError);
  });
});
