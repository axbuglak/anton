import { describe, expect, it } from "vitest";
import { stallingScript, textScript } from "../application/chat-test-harness.js";
import { waitUntil } from "../sse/sse.test-support.js";
import { parseWireEvents } from "../sse/sse-test-client.test-support.js";
import type { ApiErrorCode } from "@anton/shared";
import type { SseClient } from "../sse/sse-test-client.test-support.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const EVENTS_PATH = (runId: string): string => `/api/v1/runs/${runId}/events`;

const startHarness = useApiHarness();

async function expectStreamError(
  client: SseClient,
  status: number,
  code: ApiErrorCode,
): Promise<void> {
  const head = await client.head;
  await client.ended;
  expect(head.headers["content-type"]).toContain("application/json");
  expectApiError(
    {
      status: head.status,
      headers: head.headers,
      text: client.text(),
      body: JSON.parse(client.text()),
    },
    status,
    code,
  );
}

describe("GET /api/v1/runs/:id/events", { timeout: TEST_TIMEOUT_MS }, () => {
  it("answers 404 run_not_found for an unknown run and 400 for a malformed id", async () => {
    const harness = await startHarness();
    await expectStreamError(harness.openEventStream("run_UNKNOWN"), 404, "run_not_found");
    await expectStreamError(harness.openEventStream("bad"), 400, "validation_failed");
    expect(harness.registry.size).toBe(0);
  });

  it("answers 400 bad_request for a malformed Last-Event-ID", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await harness.runChat(conversationId, "hi", textScript("ok"));

    for (const value of ["abc", "-1", "1.5", "1 2"]) {
      await expectStreamError(
        harness.openEventStream(runId, { "last-event-id": value }),
        400,
        "bad_request",
      );
    }
  });

  it("answers 410 replay_gap when Last-Event-ID is ahead of the run", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await harness.runChat(conversationId, "hi", textScript("ok"));

    await expectStreamError(
      harness.openEventStream(runId, { "last-event-id": "999" }),
      410,
      "replay_gap",
    );
    expect(harness.registry.size).toBe(0);
  });

  it("answers 503 sse_capacity when the registry is full", async () => {
    const harness = await startHarness({ maxSseConnections: 1 });
    const conversationId = await harness.createConversation();
    harness.provider.enqueue(stallingScript("a"));
    const sent = await harness.json("POST", `/api/v1/conversations/${conversationId}/messages`, {
      text: "hi",
    });
    const { runId } = sent.body as { runId: string };

    const first = harness.openEventStream(runId);
    expect((await first.head).status).toBe(200);
    await expectStreamError(harness.openEventStream(runId), 503, "sse_capacity");

    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    await first.ended;
  });

  it("resumes after Last-Event-ID with only the later events", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId, events } = await harness.runChat(conversationId, "hi", textScript("a", "b"));
    expect(events.length).toBe(5);

    const resumed = harness.openEventStream(runId, { "last-event-id": "3" });
    expect((await resumed.head).status).toBe(200);
    await resumed.ended;
    const later = parseWireEvents(resumed.text());
    expect(later.map((event) => event.seq)).toEqual([4, 5]);
    expect(resumed.endedCleanly()).toBe(true);
  });

  it("replays a finished run in full for a late client", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await harness.runChat(conversationId, "hi", textScript("late"));

    const client = harness.openEventStream(runId);
    await client.ended;
    expect(parseWireEvents(client.text()).map((event) => event.seq)).toEqual([1, 2, 3, 4]);
  });

  it("releases the connection slot and the subscription when the client leaves", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    harness.provider.enqueue(stallingScript("a"));
    const sent = await harness.json("POST", `/api/v1/conversations/${conversationId}/messages`, {
      text: "hi",
    });
    const { runId } = sent.body as { runId: string };

    const client = harness.openEventStream(runId);
    await waitUntil(() => harness.registry.size === 1);
    client.abort();
    await waitUntil(() => harness.registry.size === 0);

    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    await harness.waitForIdle(conversationId);
  });

  it("answers HEAD with the JSON 404 and touches neither registry nor bus", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await harness.runChat(conversationId, "hi", textScript("ok"));
    const before = harness.subscribeCalls;

    const response = await harness.json("HEAD", EVENTS_PATH(runId));

    expect(response.status).toBe(404);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(harness.subscribeCalls).toBe(before);
    expect(harness.registry.size).toBe(0);
  });

  it("does not accept other methods on the stream route", async () => {
    const harness = await startHarness();
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await harness.json(method, EVENTS_PATH("run_01ABC"));
      expectApiError(response, 404, "not_found");
    }
  });
});
