import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { Message } from "@anton/domain";
import { ApiError, InvalidArgumentError, ReplayGapError, createApiClient } from "@anton/api-client";
import type { ApiClient, FetchLike } from "@anton/api-client";
import { healthResponseSchema } from "@anton/shared";
import type { AntonEvent } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { stallingScript, textScript } from "../application/chat-test-harness.js";
import { waitUntil } from "../sse/sse.test-support.js";
import { createSteppingClock, useApiHarness } from "./api-test-harness.js";
import type { ApiHarness } from "./api-test-harness.js";

// Contract test: the real client (global fetch, real HTTP) against the real Fastify app. It
// proves the two sides agree on paths, headers, status codes, error envelopes and the SSE wire.

const TEST_TIMEOUT_MS = 15_000;
const UNKNOWN_CONVERSATION_ID = "conv_UNKNOWN01";
const UNKNOWN_RUN_ID = "run_UNKNOWN01";
const AHEAD_OF_RUN_SEQ = 999;
const FIRST_DELTA_SEQ = 2;
const SECOND_DELTA_SEQ = 3;
// textScript("a", "b"): run.started, delta, delta, assistant.message, run.completed.
const TEXT_RUN_EVENT_COUNT = 5;

const startHarness = useApiHarness();

interface TestClient {
  readonly client: ApiClient;
  /** Every fetch call the client made, in order. */
  readonly calls: { readonly url: string; readonly headers: Headers }[];
}

function urlOf(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

// Zero jitter makes every reconnect delay 0 ms, so no test waits for a backoff.
function createClient(harness: ApiHarness, fetchOverride?: FetchLike): TestClient {
  const calls: TestClient["calls"] = [];
  const baseFetch: FetchLike = fetchOverride ?? ((input, init) => globalThis.fetch(input, init));
  const recordingFetch: FetchLike = (input, init) => {
    calls.push({ url: urlOf(input), headers: new Headers(init?.headers) });
    return baseFetch(input, init);
  };
  const client = createApiClient({
    baseUrl: `http://127.0.0.1:${String(harness.port)}`,
    fetch: recordingFetch,
    random: () => 0,
  });
  return { client, calls };
}

async function collect(stream: AsyncIterable<AntonEvent>): Promise<AntonEvent[]> {
  const events: AntonEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function seqsOf(events: readonly AntonEvent[]): number[] {
  return events.map((event) => event.seq);
}

function deltaText(events: readonly AntonEvent[]): string {
  return events
    .map((event) => (event.type === "assistant.delta" ? event.payload.text : ""))
    .join("");
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

async function startStalledRun(
  harness: ApiHarness,
  client: ApiClient,
  ...chunks: string[]
): Promise<{ readonly conversationId: string; readonly runId: string }> {
  const { id: conversationId } = await client.createConversation();
  harness.provider.enqueue(stallingScript(...chunks));
  const { runId } = await client.sendMessage(conversationId, "hi");
  return { conversationId, runId };
}

/** Reads events until `seq` was seen, so a stalled run is known to be live and subscribed. */
async function readUntilSeq(
  iterator: AsyncIterator<AntonEvent>,
  seq: number,
): Promise<AntonEvent[]> {
  const events: AntonEvent[] = [];
  while ((events.at(-1)?.seq ?? 0) < seq) {
    const next = await iterator.next();
    if (next.done === true) {
      throw new Error("the stream ended early");
    }
    events.push(next.value);
  }
  return events;
}

/**
 * Wraps a fetch so the body of the first event stream can be cut on demand, like a dropped
 * connection. The upstream is cancelled so the server sees the client leave.
 */
function createCuttableFetch(): { readonly fetch: FetchLike; readonly cut: () => void } {
  let cutFirstStream: () => void = () => undefined;
  let eventStreams = 0;
  const wrapped: FetchLike = async (input, init) => {
    const response = await globalThis.fetch(input, init);
    if (!urlOf(input).endsWith("/events") || response.body === null) {
      return response;
    }
    eventStreams += 1;
    if (eventStreams > 1) {
      return response;
    }
    const upstream = response.body.getReader();
    const downstream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        cutFirstStream = () => {
          controller.error(new TypeError("terminated"));
          void upstream.cancel().catch(() => undefined);
        };
      },
      pull: async (controller) => {
        const chunk = await upstream.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        controller.enqueue(chunk.value as Uint8Array);
      },
      cancel: () => upstream.cancel(),
    });
    return new Response(downstream, { status: response.status, headers: response.headers });
  };
  return {
    fetch: wrapped,
    cut: () => {
      cutFirstStream();
    },
  };
}

describe("api-client against the real server", { timeout: TEST_TIMEOUT_MS }, () => {
  describe("health and conversations", () => {
    it("returns a health response that matches the shared schema", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);

      const health = await client.getHealth();

      expect(healthResponseSchema.parse(health)).toEqual(health);
      expect(health.version).toBe("0.0.0-test");
    });

    it("creates a conversation with and without a body", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);

      const untitled = await client.createConversation();
      const titled = await client.createConversation({ title: "Plan" });

      expect(untitled.id).toMatch(/^conv_/);
      expect(untitled.activeRunId).toBeNull();
      expect(untitled.archivedAt).toBeNull();
      expect(titled.title).toBe("Plan");
      expect(await client.getConversation(titled.id)).toEqual(titled);
    });

    it("pages the list with limit and cursor without repeating or dropping an item", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const created = [
        await client.createConversation({ title: "one" }),
        await client.createConversation({ title: "two" }),
        await client.createConversation({ title: "three" }),
      ];

      const first = await client.listConversations({ limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();
      const second = await client.listConversations({
        limit: 2,
        ...(first.nextCursor === null ? {} : { cursor: first.nextCursor }),
      });
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeNull();

      const listed = [...first.items, ...second.items].map((item) => item.id).sort();
      expect(listed).toEqual(created.map((item) => item.id).sort());
    });

    it("renames and archives a conversation", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id } = await client.createConversation({ title: "Old" });

      const renamed = await client.updateConversation(id, { title: "New" });
      expect(renamed.title).toBe("New");
      expect(renamed.archivedAt).toBeNull();

      const archived = await client.updateConversation(id, { archived: true });
      expect(archived.archivedAt).not.toBeNull();
      expect(archived.title).toBe("New");

      const restored = await client.updateConversation(id, { archived: false });
      expect(restored.archivedAt).toBeNull();
    });
  });

  describe("history", () => {
    it("shows the auto-title through getConversation and the list after the first send", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id } = await client.createConversation();
      harness.provider.enqueue(textScript("ok"));

      await client.sendMessage(id, "  Plan my\ntrip to Rome  ");
      await harness.waitForIdle(id);

      expect((await client.getConversation(id)).title).toBe("Plan my trip to Rome");
      const listed = await client.listConversations();
      expect(listed.items.find((item) => item.id === id)?.title).toBe("Plan my trip to Rome");
    });

    it("lists the conversation with the newest message activity first", async () => {
      // A stepping clock: on the real clock the two creates can share a millisecond, and a tie
      // falls back to the random id order.
      const harness = await startHarness({ clock: createSteppingClock() });
      const { client } = createClient(harness);
      const older = await client.createConversation({ title: "older" });
      const newer = await client.createConversation({ title: "newer" });
      expect((await client.listConversations()).items.map((item) => item.id)).toEqual([
        newer.id,
        older.id,
      ]);

      harness.provider.enqueue(textScript("ok"));
      await client.sendMessage(older.id, "wake up");
      await harness.waitForIdle(older.id);

      expect((await client.listConversations()).items.map((item) => item.id)).toEqual([
        older.id,
        newer.id,
      ]);
    });

    it("hides an archived conversation from the list and shows it again after a restore", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id } = await client.createConversation({ title: "keep" });

      await client.updateConversation(id, { archived: true });
      expect((await client.listConversations()).items.map((item) => item.id)).not.toContain(id);

      await client.updateConversation(id, { archived: false });
      expect((await client.listConversations()).items.map((item) => item.id)).toContain(id);
    });
  });

  describe("error mapping", () => {
    it("maps an unknown conversation to an ApiError with code, status and requestId", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);

      const error = await rejectionOf(client.getConversation(UNKNOWN_CONVERSATION_ID));

      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.code).toBe("conversation_not_found");
      expect(apiError.status).toBe(404);
      expect(apiError.requestId).not.toBe("");
    });

    it("maps a send to an unknown conversation to conversation_not_found", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);

      const error = await rejectionOf(client.sendMessage(UNKNOWN_CONVERSATION_ID, "hi"));

      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe("conversation_not_found");
      expect((error as ApiError).status).toBe(404);
    });

    it("maps schema violations to validation_failed with the failing fields", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);

      const tooLong = await rejectionOf(client.createConversation({ title: "t".repeat(201) }));
      expect(tooLong).toBeInstanceOf(ApiError);
      const longError = tooLong as ApiError;
      expect(longError.status).toBe(400);
      expect(longError.code).toBe("validation_failed");
      expect(longError.fields?.map((field) => field.path)).toEqual(["body.title"]);

      const { id } = await client.createConversation();
      const emptyPatch = (await rejectionOf(client.updateConversation(id, {}))) as ApiError;
      expect(emptyPatch.code).toBe("validation_failed");
      expect(emptyPatch.fields?.length).toBeGreaterThan(0);
    });

    it("maps an empty message to invalid_text and a bad cursor to invalid_cursor", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id } = await client.createConversation();

      const emptyText = (await rejectionOf(client.sendMessage(id, "  "))) as ApiError;
      expect(emptyText.status).toBe(400);
      expect(emptyText.code).toBe("invalid_text");

      const badCursor = (await rejectionOf(
        client.listConversations({ cursor: "not-a-cursor" }),
      )) as ApiError;
      expect(badCursor).toBeInstanceOf(ApiError);
      expect(badCursor.status).toBe(400);
      expect(badCursor.code).toBe("invalid_cursor");
    });

    it("maps a send during an active run to 409 conversation_busy", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { conversationId, runId } = await startStalledRun(harness, client, "a");

      const error = (await rejectionOf(client.sendMessage(conversationId, "again"))) as ApiError;

      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(409);
      expect(error.code).toBe("conversation_busy");
      await client.cancelRun(runId);
      await harness.waitForIdle(conversationId);
    });

    it("never sends a request for a malformed id", async () => {
      const harness = await startHarness();
      const { client, calls } = createClient(harness);

      await expect(client.getConversation("../x")).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(client.sendMessage("bad", "hi")).rejects.toBeInstanceOf(InvalidArgumentError);
      await expect(client.cancelRun("bad")).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(() => client.streamRunEvents("bad")).toThrow(InvalidArgumentError);

      expect(calls).toHaveLength(0);
    });
  });

  describe("sending and streaming", () => {
    it("streams a run from run.started to run.completed and matches the stored messages", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id: conversationId } = await client.createConversation();
      harness.provider.enqueue(textScript("Hel", "lo"));

      const { runId } = await client.sendMessage(conversationId, "hi");
      const events = await collect(client.streamRunEvents(runId));

      expect(runId).toMatch(/^run_/);
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "assistant.delta",
        "assistant.delta",
        "assistant.message",
        "run.completed",
      ]);
      expect(seqsOf(events)).toEqual([1, 2, 3, 4, 5]);
      expect(events.every((event) => event.runId === runId)).toBe(true);

      await harness.waitForIdle(conversationId);
      const messages = await client.listMessages(conversationId);
      expect(messages.items.map((message) => message.role)).toEqual(["user", "assistant"]);
      expect(messages.items[0]?.text).toBe("hi");
      const assistant = messages.items[1];
      expect(assistant?.status).toBe("complete");
      expect(assistant?.text).toBe("Hello");
      expect(assistant?.text).toBe(deltaText(events));
      expect((await client.getConversation(conversationId)).activeRunId).toBeNull();
    });

    it("returns tool-call transcripts through the strict message DTO as capped previews, never as chat text", async () => {
      const SECRET_ARGUMENT = "TOOL_ARGUMENT";
      const SECRET_RESULT = "TOOL_RESULT";
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id: conversationId } = await client.createConversation();
      const { messages } = harness.repositories;
      const append = (message: Message): void => {
        messages.append({ conversationId, message, status: "complete" });
      };
      append(userMessage("What is 2+2?"));
      append(
        assistantMessage("", [
          { id: "call_1", name: "math.add", arguments: { a: SECRET_ARGUMENT } },
        ]),
      );
      append(toolResultMessage("call_1", SECRET_RESULT));
      append(assistantMessage("It is 4."));

      const page = await client.listMessages(conversationId);

      expect(page.items.map((message) => [message.role, message.text])).toEqual([
        ["user", "What is 2+2?"],
        ["assistant", ""],
        ["tool", ""],
        ["assistant", "It is 4."],
      ]);
      // Calls and results travel only in their own preview fields (ADR-0027), not as text.
      expect(page.items[1]?.toolCalls).toEqual([
        { id: "call_1", toolName: "math.add", argumentsPreview: `{"a":"${SECRET_ARGUMENT}"}` },
      ]);
      expect(page.items[2]?.toolResult).toMatchObject({
        toolCallId: "call_1",
        preview: SECRET_RESULT,
      });
      expect(page.items.map((message) => message.sequence)).toEqual([1, 2, 3, 4]);
    });

    it("pages messages with limit and cursor", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id: conversationId } = await client.createConversation();
      harness.provider.enqueue(textScript("ok"));
      const { runId } = await client.sendMessage(conversationId, "hi");
      await collect(client.streamRunEvents(runId));
      await harness.waitForIdle(conversationId);

      const first = await client.listMessages(conversationId, { limit: 1 });
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).not.toBeNull();
      const second = await client.listMessages(conversationId, {
        limit: 1,
        ...(first.nextCursor === null ? {} : { cursor: first.nextCursor }),
      });

      expect([first.items[0]?.role, second.items[0]?.role]).toEqual(["user", "assistant"]);
      expect(second.nextCursor).toBeNull();
    });

    it("cancels a run mid-stream and ends with run.cancelled", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { conversationId, runId } = await startStalledRun(harness, client, "a");
      const stream = client.streamRunEvents(runId);
      const iterator = stream;

      const seen = await readUntilSeq(iterator, FIRST_DELTA_SEQ);
      const cancel = await client.cancelRun(runId);
      const rest: AntonEvent[] = [];
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
        rest.push(next.value);
      }
      const events = [...seen, ...rest];

      expect(cancel.outcome).toBe("cancel_requested");
      expect(events.at(-1)?.type).toBe("run.cancelled");
      expect(seqsOf(events)).toEqual(events.map((_event, index) => index + 1));
      expect(events[0]?.type).toBe("run.started");
      await harness.waitForIdle(conversationId);
      const messages = await client.listMessages(conversationId);
      expect(messages.items.at(-1)?.status).toBe("cancelled");
      expect(harness.registry.size).toBe(0);
    });

    it("answers not_active for a finished and for an unknown run", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id: conversationId } = await client.createConversation();
      harness.provider.enqueue(textScript("ok"));
      const { runId } = await client.sendMessage(conversationId, "hi");
      await collect(client.streamRunEvents(runId));
      await harness.waitForIdle(conversationId);

      expect(await client.cancelRun(runId)).toEqual({ outcome: "not_active" });
      expect(await client.cancelRun(UNKNOWN_RUN_ID)).toEqual({ outcome: "not_active" });
    });
  });

  describe("attaching and replaying", () => {
    it("attaches to an active run found via activeRunId and streams it from the start", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { conversationId, runId } = await startStalledRun(harness, client, "a");

      const conversation = await client.getConversation(conversationId);
      expect(conversation.activeRunId).toBe(runId);
      const listed = await client.listConversations();
      expect(listed.items.find((item) => item.id === conversationId)?.activeRunId).toBe(runId);

      const iterator = client.streamRunEvents(conversation.activeRunId ?? "");
      const seen = await readUntilSeq(iterator, FIRST_DELTA_SEQ);
      expect(seen.map((event) => event.type)).toEqual(["run.started", "assistant.delta"]);
      expect(seqsOf(seen)).toEqual([1, 2]);

      await client.cancelRun(runId);
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
        // Drain to the terminal event so the connection closes cleanly.
      }
      await harness.waitForIdle(conversationId);
    });

    it("replays a finished run in full, and only the events after afterSeq on request", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id: conversationId } = await client.createConversation();
      harness.provider.enqueue(textScript("a", "b"));
      const { runId } = await client.sendMessage(conversationId, "hi");
      const live = await collect(client.streamRunEvents(runId));
      await harness.waitForIdle(conversationId);

      const replay = await collect(client.streamRunEvents(runId));
      const tail = await collect(client.streamRunEvents(runId, { afterSeq: SECOND_DELTA_SEQ }));
      const nothing = await collect(
        client.streamRunEvents(runId, { afterSeq: TEXT_RUN_EVENT_COUNT - 1 }),
      );

      expect(live).toHaveLength(TEXT_RUN_EVENT_COUNT);
      expect(replay).toEqual(live);
      expect(seqsOf(tail)).toEqual([4, 5]);
      expect(seqsOf(nothing)).toEqual([5]);
    });

    it("rejects with ReplayGapError when afterSeq is ahead of the run", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { id: conversationId } = await client.createConversation();
      harness.provider.enqueue(textScript("ok"));
      const { runId } = await client.sendMessage(conversationId, "hi");
      await collect(client.streamRunEvents(runId));
      await harness.waitForIdle(conversationId);

      const error = await rejectionOf(
        collect(client.streamRunEvents(runId, { afterSeq: AHEAD_OF_RUN_SEQ })),
      );

      expect(error).toBeInstanceOf(ReplayGapError);
      expect((error as ReplayGapError).status).toBe(410);
      expect((error as ReplayGapError).code).toBe("replay_gap");
      expect(harness.registry.size).toBe(0);
    });

    it("rejects with a plain 404 run_not_found ApiError for an unknown run", async () => {
      const harness = await startHarness();
      const { client, calls } = createClient(harness);

      const error = await rejectionOf(collect(client.streamRunEvents(UNKNOWN_RUN_ID)));

      expect(error).toBeInstanceOf(ApiError);
      expect(error).not.toBeInstanceOf(ReplayGapError);
      expect((error as ApiError).status).toBe(404);
      expect((error as ApiError).code).toBe("run_not_found");
      // A 404 is final: the client must not retry it.
      expect(calls).toHaveLength(1);
    });
  });

  describe("connection handling", () => {
    it("resumes with Last-Event-ID after a dropped connection and yields each event once, in order", async () => {
      const harness = await startHarness();
      const cuttable = createCuttableFetch();
      const { client, calls } = createClient(harness, cuttable.fetch);
      const { conversationId, runId } = await startStalledRun(harness, client, "a", "b");
      const reconnects: number[] = [];
      const iterator = client.streamRunEvents(runId, {
        onReconnect: (info) => reconnects.push(info.lastSeq),
      });

      const beforeDrop = await readUntilSeq(iterator, SECOND_DELTA_SEQ);
      await waitUntil(() => harness.registry.size === 1);
      cuttable.cut();
      // The server notices the dead connection; the client has already asked to resume.
      await waitUntil(() => harness.registry.size === 0);
      await client.cancelRun(runId);
      const afterDrop: AntonEvent[] = [];
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
        afterDrop.push(next.value);
      }
      const events = [...beforeDrop, ...afterDrop];

      expect(reconnects).toEqual([SECOND_DELTA_SEQ]);
      const eventCalls = calls.filter((call) => call.url.endsWith("/events"));
      expect(eventCalls).toHaveLength(2);
      expect(eventCalls[0]?.headers.get("last-event-id")).toBeNull();
      expect(eventCalls[1]?.headers.get("last-event-id")).toBe(String(SECOND_DELTA_SEQ));
      expect(seqsOf(events)).toEqual(events.map((_event, index) => index + 1));
      expect(events.map((event) => event.type).slice(0, 3)).toEqual([
        "run.started",
        "assistant.delta",
        "assistant.delta",
      ]);
      expect(events.at(-1)?.type).toBe("run.cancelled");
      await harness.waitForIdle(conversationId);
      expect(harness.registry.size).toBe(0);
    });

    it("releases the server connection when the caller aborts the stream", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { conversationId, runId } = await startStalledRun(harness, client, "a");
      const controller = new AbortController();
      const iterator = client.streamRunEvents(runId, { signal: controller.signal });

      await readUntilSeq(iterator, FIRST_DELTA_SEQ);
      await waitUntil(() => harness.registry.size === 1);
      const subscribesBefore = harness.subscribeCalls;
      controller.abort(new Error("stop"));

      await expect(iterator.next()).rejects.toThrow("stop");
      await waitUntil(() => harness.registry.size === 0);
      // The abort is final: the client does not reconnect.
      expect(harness.subscribeCalls).toBe(subscribesBefore);

      await client.cancelRun(runId);
      await harness.waitForIdle(conversationId);
    });

    it("releases the server connection when the consumer stops iterating", async () => {
      const harness = await startHarness();
      const { client } = createClient(harness);
      const { conversationId, runId } = await startStalledRun(harness, client, "a");

      for await (const event of client.streamRunEvents(runId)) {
        if (event.seq === FIRST_DELTA_SEQ) {
          break;
        }
      }

      await waitUntil(() => harness.registry.size === 0);
      await client.cancelRun(runId);
      await harness.waitForIdle(conversationId);
    });

    it("rejects an already aborted call without a request", async () => {
      const harness = await startHarness();
      const { client, calls } = createClient(harness);
      const controller = new AbortController();
      controller.abort(new Error("early"));

      await expect(client.getHealth({ signal: controller.signal })).rejects.toThrow("early");

      expect(calls).toHaveLength(0);
    });
  });
});
