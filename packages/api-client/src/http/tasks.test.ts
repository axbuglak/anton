import { describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../types.js";
import { InvalidArgumentError, createApiClient } from "./index.js";

vi.mock("../sse/index.js", () => ({ streamRunEvents: vi.fn(), streamNotifications: vi.fn() }));

const job = {
  id: "job_01ABC",
  type: "schedule.reminder",
  status: "failed",
  attempts: 3,
  maxAttempts: 3,
  scheduledAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:01:00.000Z",
  errorCode: "handler_failed",
  replaySafe: true,
  cancelRequested: false,
  retryable: true,
  notificationLink: "/tasks",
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

describe("task calls", () => {
  it("lists jobs with the filter in the query and validates the strict shape", async () => {
    const { client, calls } = clientWith({ items: [job], hasMore: false, nextBefore: null });
    const list = await client.listJobs({ status: ["failed", "queued"], type: "demo.a", limit: 5 });
    expect(list.items[0]?.errorCode).toBe("handler_failed");
    expect(calls[0]?.url).toBe("/api/v1/jobs?status=failed%2Cqueued&type=demo.a&limit=5");
  });

  it("rejects a response that carries a field the DTO does not declare (a payload)", async () => {
    const { client } = clientWith({
      items: [{ ...job, payload: { secret: "x" } }],
      hasMore: false,
      nextBefore: null,
    });
    await expect(client.listJobs()).rejects.toThrow();
  });

  it("posts the four actions to their paths and refuses a malformed id before any request", async () => {
    const { client, calls } = clientWith({ outcome: "retried", job });
    await client.retryJob("job_01ABC");
    await client.cancelJob("job_01ABC");
    expect(calls.map((call) => `${String(call.init.method)} ${call.url}`)).toEqual([
      "POST /api/v1/jobs/job_01ABC/retry",
      "POST /api/v1/jobs/job_01ABC/cancel",
    ]);
    await expect(client.retryJob("../x")).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(client.pauseSchedule("job_01ABC")).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});
