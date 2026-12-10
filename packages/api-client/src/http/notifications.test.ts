import { describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../types.js";
import { InvalidArgumentError, createApiClient } from "./index.js";

vi.mock("../sse/index.js", () => ({ streamRunEvents: vi.fn(), streamNotifications: vi.fn() }));

const dto = {
  id: "ntf_01ABC",
  seq: 3,
  kind: "job_failed",
  title: "A background job failed",
  body: "",
  link: null,
  occurrences: 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  read: false,
};

function clientWith(body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = (input, init) => {
    calls.push({ url: typeof input === "string" ? input : "", init: init ?? {} });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
  return { client: createApiClient({ fetch }), calls };
}

describe("notification calls", () => {
  it("lists with the filter, page size and cursor in the query", async () => {
    const { client, calls } = clientWith({ items: [dto], unreadCount: 1, hasMore: false });
    const list = await client.listNotifications({ unread: true, limit: 5, before: 9 });
    expect(list.items[0]?.occurrences).toBe(2);
    expect(calls[0]?.url).toBe("/api/v1/notifications?unread=true&limit=5&before=9");
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("marks one read with a POST that carries the client header, after validating the id", async () => {
    const { client, calls } = clientWith({
      notification: { ...dto, read: true },
      unreadCount: 0,
    });
    await client.markNotificationRead("ntf_01ABC");
    expect(calls[0]?.url).toBe("/api/v1/notifications/ntf_01ABC/read");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.stringify(calls[0]?.init.headers)).toContain("X-Anton-Client");
    await expect(client.markNotificationRead("../x")).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(1);
  });

  it("marks all read", async () => {
    const { client, calls } = clientWith({ updated: 3, unreadCount: 0 });
    expect(await client.markAllNotificationsRead()).toEqual({ updated: 3, unreadCount: 0 });
    expect(calls[0]?.url).toBe("/api/v1/notifications/read-all");
  });

  it("refuses a response that does not match the schema", async () => {
    const { client } = clientWith({
      items: [{ ...dto, extra: "x" }],
      unreadCount: 1,
      hasMore: false,
    });
    await expect(client.listNotifications()).rejects.toBeDefined();
  });
});
