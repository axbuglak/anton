import {
  cancelRunResponseSchema,
  conversationDtoSchema,
  messageDtoSchema,
  pageSchema,
  sendMessageResponseSchema,
} from "@anton/shared";
import type { MessageDto } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { stallingScript, textScript } from "../application/chat-test-harness.js";
import { waitUntil } from "../sse/sse.test-support.js";
import { parseWireEvents } from "../sse/sse-test-client.test-support.js";
import { expectApiError, useApiHarness } from "./api-test-harness.js";
import type { ApiHarness } from "./api-test-harness.js";

const TEST_TIMEOUT_MS = 15_000;
const CONVERSATIONS = "/api/v1/conversations";
const messagePageSchema = pageSchema(messageDtoSchema);

const startHarness = useApiHarness();

function messagesPath(conversationId: string): string {
  return `${CONVERSATIONS}/${conversationId}/messages`;
}

async function readMessages(harness: ApiHarness, conversationId: string): Promise<MessageDto[]> {
  const response = await harness.json("GET", messagesPath(conversationId));
  expect(response.status).toBe(200);
  return messagePageSchema.parse(response.body).items;
}

async function activeRunIdOf(harness: ApiHarness, conversationId: string): Promise<string | null> {
  const response = await harness.json("GET", `${CONVERSATIONS}/${conversationId}`);
  return conversationDtoSchema.parse(response.body).activeRunId;
}

async function sendStalledRun(
  harness: ApiHarness,
  conversationId: string,
): Promise<{ readonly runId: string }> {
  harness.provider.enqueue(stallingScript("partial "));
  const sent = await harness.json("POST", messagesPath(conversationId), { text: "Hold on" });
  expect(sent.status).toBe(202);
  return sendMessageResponseSchema.parse(sent.body);
}

describe("send, stream and read back", { timeout: TEST_TIMEOUT_MS }, () => {
  it("answers 202, streams the run in order and persists both messages", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    harness.provider.enqueue(textScript("Hel", "lo"));

    const sent = await harness.json("POST", messagesPath(conversationId), { text: " Hi there " });
    expect(sent.status).toBe(202);
    const { runId } = sendMessageResponseSchema.parse(sent.body);

    const { events } = await readRunThroughStream(harness, runId, conversationId);

    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.delta",
      "assistant.message",
      "run.completed",
    ]);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);

    const messages = await readMessages(harness, conversationId);
    expect(messages.map((message) => [message.sequence, message.role, message.status])).toEqual([
      [1, "user", "complete"],
      [2, "assistant", "complete"],
    ]);
    expect(messages.map((message) => message.text)).toEqual(["Hi there", "Hello"]);
  });

  it("shows the active run on the conversation during the run and null after", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await sendStalledRun(harness, conversationId);

    expect(await activeRunIdOf(harness, conversationId)).toBe(runId);
    const listed = pageSchema(conversationDtoSchema).parse(
      (await harness.json("GET", CONVERSATIONS)).body,
    );
    expect(listed.items.find((item) => item.id === conversationId)?.activeRunId).toBe(runId);

    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    await harness.waitForIdle(conversationId);
    expect(await activeRunIdOf(harness, conversationId)).toBeNull();
  });

  it("walks the message pages in sequence order", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    for (const text of ["one", "two"]) {
      await harness.runChat(conversationId, text, textScript(`re ${text}`));
    }

    const texts: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string =
        cursor === null ? "limit=3" : `limit=3&cursor=${encodeURIComponent(cursor)}`;
      const page = messagePageSchema.parse(
        (await harness.json("GET", `${messagesPath(conversationId)}?${query}`)).body,
      );
      texts.push(...page.items.map((item) => item.text));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(texts).toEqual(["one", "re one", "two", "re two"]);
  });
});

async function readRunThroughStream(harness: ApiHarness, runId: string, conversationId: string) {
  const client = harness.openEventStream(runId);
  expect((await client.head).status).toBe(200);
  await client.ended;
  await harness.waitForIdle(conversationId);
  return { events: parseWireEvents(client.text()) };
}

describe("cancel", { timeout: TEST_TIMEOUT_MS }, () => {
  it("cancels a streaming run once and answers not_active afterwards", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await sendStalledRun(harness, conversationId);
    const client = harness.openEventStream(runId);
    await waitUntil(() => client.text().includes("event: assistant.delta"));

    const cancelled = await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelRunResponseSchema.parse(cancelled.body)).toEqual({ outcome: "cancel_requested" });

    await client.ended;
    expect(client.endedCleanly()).toBe(true);
    expect(client.text()).toContain("event: run.cancelled");
    await harness.waitForIdle(conversationId);

    const assistant = (await readMessages(harness, conversationId)).find(
      (message) => message.role === "assistant",
    );
    expect(assistant?.status).toBe("cancelled");

    const again = await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
    expect(again.status).toBe(200);
    expect(cancelRunResponseSchema.parse(again.body)).toEqual({ outcome: "not_active" });
  });

  it("answers an unknown run id exactly like a finished one", async () => {
    const harness = await startHarness();
    const unknown = await harness.json("POST", "/api/v1/runs/run_UNKNOWN/cancel");
    expect(unknown.status).toBe(200);
    expect(cancelRunResponseSchema.parse(unknown.body)).toEqual({ outcome: "not_active" });
  });

  it("rejects a malformed run id with 400", async () => {
    const harness = await startHarness();
    expectApiError(await harness.json("POST", "/api/v1/runs/bad/cancel"), 400, "validation_failed");
    expectApiError(
      await harness.json("POST", "/api/v1/runs/conv_01ABC/cancel"),
      400,
      "validation_failed",
    );
  });
});

describe("restart persistence", { timeout: TEST_TIMEOUT_MS }, () => {
  it("keeps history across a rebuild on the same database file", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation("Kept");
    await harness.runChat(conversationId, "remember me", textScript("noted"));

    await harness.restart();

    const fetched = await harness.json("GET", `${CONVERSATIONS}/${conversationId}`);
    expect(conversationDtoSchema.parse(fetched.body).title).toBe("Kept");
    const messages = await readMessages(harness, conversationId);
    expect(messages.map((message) => message.text)).toEqual(["remember me", "noted"]);
    expect(messages.map((message) => message.status)).toEqual(["complete", "complete"]);
  });

  it("recovers a message left streaming by the previous process as failed", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    await harness.runChat(conversationId, "question", textScript("answer"));

    await harness.restart((database) => {
      database.exec("UPDATE messages SET status = 'streaming' WHERE role = 'assistant'");
    });

    const messages = await readMessages(harness, conversationId);
    expect(messages.map((message) => message.status)).toEqual(["complete", "failed"]);
  });
});

describe("concurrency and lifecycle", { timeout: TEST_TIMEOUT_MS }, () => {
  it("lets exactly one of two racing sends start a run", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    harness.provider.enqueue(stallingScript("a")).enqueue(stallingScript("b"));

    const responses = await Promise.all([
      harness.json("POST", messagesPath(conversationId), { text: "first" }),
      harness.json("POST", messagesPath(conversationId), { text: "second" }),
    ]);

    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([202, 409]);
    const rejected = responses.find((response) => response.status === 409);
    if (rejected === undefined) throw new Error("expected a 409");
    expectApiError(rejected, 409, "conversation_busy");
    const accepted = responses.find((response) => response.status === 202);
    const { runId } = sendMessageResponseSchema.parse(accepted?.body);
    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
  });

  it("answers 409 conversation_busy for a send during a run", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    const { runId } = await sendStalledRun(harness, conversationId);

    expectApiError(
      await harness.json("POST", messagesPath(conversationId), { text: "again" }),
      409,
      "conversation_busy",
    );
    await harness.json("POST", `/api/v1/runs/${runId}/cancel`);
  });

  it("answers 409 conversation_archived for a send to an archived conversation", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    await harness.json("PATCH", `${CONVERSATIONS}/${conversationId}`, { archived: true });

    expectApiError(
      await harness.json("POST", messagesPath(conversationId), { text: "hello" }),
      409,
      "conversation_archived",
    );
  });

  it("answers 503 shutting_down after the chat service shut down", async () => {
    const harness = await startHarness();
    const conversationId = await harness.createConversation();
    await harness.chat?.shutdown();

    expectApiError(
      await harness.json("POST", messagesPath(conversationId), { text: "hello" }),
      503,
      "shutting_down",
    );
  });

  it("answers 503 model_unavailable without a provider while the rest keeps working", async () => {
    const harness = await startHarness({ withModel: false });
    const conversationId = await harness.createConversation();

    expectApiError(
      await harness.json("POST", messagesPath(conversationId), { text: "hello" }),
      503,
      "model_unavailable",
    );
    expect((await harness.json("GET", `${CONVERSATIONS}/${conversationId}`)).status).toBe(200);
    expect((await harness.json("GET", messagesPath(conversationId))).status).toBe(200);
    const cancel = await harness.json("POST", "/api/v1/runs/run_01ABC/cancel");
    expect(cancelRunResponseSchema.parse(cancel.body)).toEqual({ outcome: "not_active" });
  });

  it("answers 404 for an unknown conversation on messages and send", async () => {
    const harness = await startHarness();
    expectApiError(
      await harness.json("GET", messagesPath("conv_UNKNOWN")),
      404,
      "conversation_not_found",
    );
    expectApiError(
      await harness.json("POST", messagesPath("conv_UNKNOWN"), { text: "hello" }),
      404,
      "conversation_not_found",
    );
  });

  it("answers 400 for a malformed conversation id on messages and send", async () => {
    const harness = await startHarness();
    expectApiError(await harness.json("GET", messagesPath("nope")), 400, "validation_failed");
    expectApiError(
      await harness.json("POST", messagesPath("nope"), { text: "hello" }),
      400,
      "validation_failed",
    );
  });
});
