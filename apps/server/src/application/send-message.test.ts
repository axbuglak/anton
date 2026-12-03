import { EventBusError, RepositoryError, systemMessage } from "@anton/domain";
import type { ModelStreamEvent } from "@anton/model-providers";
import { MAX_ASSISTANT_TEXT_LENGTH, MAX_DELTA_TEXT_LENGTH } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { SendMessageError } from "./chat-errors.js";
import { MAX_CONCURRENT_RUNS } from "./chat-limits.js";
import {
  defined,
  expectRunEnded,
  expectSingleTerminal,
  findEvent,
  signalIgnoringProvider,
  stallingScript,
  storedText,
  textScript,
  throwingReturnProvider,
  useChatHarness,
} from "./chat-test-harness.js";
import { TEST_CONTEXT_BUDGET_TOKENS, TEST_SYSTEM_PROMPT } from "./chat-defaults.test-support.js";

const SECRET = "SECRET-marker-must-not-leak";
// A typed matcher: `expect.any` returns `any`, which the lint rules reject in an object literal.
const ANY_NUMBER: number = expect.any(Number) as number;
// Same shape the validator uses: a surrogate unit without its partner.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function hasLoneSurrogate(text: string): boolean {
  return LONE_SURROGATE.test(text);
}

const createHarness = useChatHarness();

function sendCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof SendMessageError) return error.code;
    throw error;
  }
  throw new Error("expected SendMessageError");
}

describe("sendMessage happy path", () => {
  it("persists both messages and publishes the exact event sequence", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("Hel", "lo"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "  Hi there  " });

    // run.started is on the bus before the caller has the run id.
    expect(harness.eventsOf(runId).map((event) => event.type)).toEqual(["run.started"]);
    await harness.waitForRun(runId);

    const [user, assistant] = harness.messagesOf(conversationId);
    expect(user?.status).toBe("complete");
    expect(storedText(defined(user))).toBe("Hi there");
    expect(assistant?.status).toBe("complete");
    expect(storedText(defined(assistant))).toBe("Hello");
    expect(assistant?.providerMetadata).toEqual({
      providerId: "fake",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2 },
      context: {
        promptVersion: TEST_SYSTEM_PROMPT.versionId,
        estimatedInputTokens: ANY_NUMBER,
        budgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
        turnsKept: 1,
        turnsDropped: 0,
        toolExchangesKept: 0,
      },
    });

    const events = expectSingleTerminal(harness.events, runId);
    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.delta",
      "assistant.message",
      "run.completed",
    ]);
    expect(findEvent(events, "run.started").payload.userMessageId).toBe(user?.id);
    expect(findEvent(events, "assistant.message").payload).toEqual({
      messageId: assistant?.id,
      text: "Hello",
    });
    expect(findEvent(events, "run.completed").payload).toEqual({
      messageId: assistant?.id,
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2 },
    });
  });

  it("sends the system prompt first and the new user message last, never the placeholder", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "question" });
    await harness.waitForRun(runId);

    const request = harness.provider.requests[0];
    expect(request?.messages[0]).toEqual(systemMessage(TEST_SYSTEM_PROMPT.text));
    expect(request?.messages).toHaveLength(2);
    expect(request?.messages[1]).toMatchObject({ role: "user" });
  });

  it("uses earlier turns as history and drops unfinished assistant rows", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();
    const { messages } = harness.storage;
    const userRow = (text: string) =>
      messages.append({
        conversationId,
        message: { role: "user", content: [{ type: "text", text }] },
        status: "complete",
      });
    const assistantRow = (text: string, status: "complete" | "failed") =>
      messages.append({
        conversationId,
        message: { role: "assistant", content: [{ type: "text", text }], toolCalls: [] },
        status,
      });
    userRow("old question");
    assistantRow("old answer", "complete");
    userRow("question that failed");
    assistantRow("partial", "failed");

    const { runId } = harness.service.sendMessage({ conversationId, text: "new question" });
    await harness.waitForRun(runId);

    const texts = harness.provider.requests[0]?.messages.map((message) =>
      message.role === "system"
        ? "system"
        : message.role === "tool"
          ? "tool"
          : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    );
    expect(texts).toEqual([
      "system",
      "old question",
      "old answer",
      "question that failed",
      "new question",
    ]);
  });

  it("allows a second send after the first run completed", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("one")).enqueue(textScript("two"));
    const conversationId = harness.createConversation();

    const first = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(first.runId);
    const second = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(second.runId);

    expect(second.runId).not.toBe(first.runId);
    expect(harness.messagesOf(conversationId).map(storedText)).toEqual(["a", "one", "b", "two"]);
    expectSingleTerminal(harness.events, second.runId);
  });

  it("completes with no usage event as zero usage", async () => {
    const harness = createHarness();
    harness.provider.enqueue([
      { type: "text-delta", text: "x" },
      { type: "done", finishReason: "stop" },
    ]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(findEvent(harness.eventsOf(runId), "run.completed").payload.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("keeps cost in usage and metadata when the provider reports it", async () => {
    const harness = createHarness();
    harness.provider.enqueue([
      { type: "text-delta", text: "x" },
      { type: "usage", usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.25 } },
      { type: "done", finishReason: "stop" },
    ]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(findEvent(harness.eventsOf(runId), "run.completed").payload.usage).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      costUsd: 0.25,
    });
    expect(harness.messagesOf(conversationId)[1]?.providerMetadata).toMatchObject({
      usage: { costUsd: 0.25 },
    });
  });
});

describe("auto-title", () => {
  const titleOf = (harness: ReturnType<typeof createHarness>, id: string): string | undefined =>
    harness.storage.conversations.get(id)?.title;

  it("titles a default-titled conversation from its first message", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({
      conversationId,
      text: "  Plan\nmy   trip  ",
    });
    await harness.waitForRun(runId);

    expect(titleOf(harness, conversationId)).toBe("Plan my trip");
  });

  it("keeps an explicit title", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.storage.conversations.create({ title: "Mine" }).id;

    const { runId } = harness.service.sendMessage({ conversationId, text: "first question" });
    await harness.waitForRun(runId);

    expect(titleOf(harness, conversationId)).toBe("Mine");
  });

  it("does not retitle on the second message", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("one")).enqueue(textScript("two"));
    const conversationId = harness.createConversation();

    const first = harness.service.sendMessage({ conversationId, text: "first question" });
    await harness.waitForRun(first.runId);
    harness.storage.conversations.rename(conversationId, "New conversation");
    const second = harness.service.sendMessage({ conversationId, text: "second question" });
    await harness.waitForRun(second.runId);

    expect(titleOf(harness, conversationId)).toBe("New conversation");
  });

  it("does not fail the send when the rename fails, and logs no text", async () => {
    const secretText = "SECRET-title-source-text";
    const harness = createHarness({
      repositoryFaults: {
        rename: () => {
          throw new RepositoryError("invalid_title");
        },
      },
    });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: secretText });
    await harness.waitForRun(runId);

    expect(harness.messagesOf(conversationId).map((stored) => stored.status)).toEqual([
      "complete",
      "complete",
    ]);
    expect(titleOf(harness, conversationId)).toBe("New conversation");
    const warning = harness.logs.find((line) => line.includes("conversation title"));
    expect(warning).toContain("invalid_title");
    expect(harness.logs.join("\n")).not.toContain(secretText);
  });
});

describe("sendMessage rejections", () => {
  it.each([["   "], [""], [42], [null], [undefined]])("rejects invalid text %j", (text) => {
    const harness = createHarness();
    const conversationId = harness.createConversation();

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text }))).toBe(
      "invalid_text",
    );

    expect(harness.messagesOf(conversationId)).toEqual([]);
    expect(harness.events).toEqual([]);
  });

  it("rejects an unknown conversation", () => {
    const harness = createHarness();

    expect(
      sendCode(() => harness.service.sendMessage({ conversationId: "conv_missing", text: "a" })),
    ).toBe("conversation_not_found");
    expect(harness.events).toEqual([]);
  });

  it("rejects an archived conversation, writes nothing and holds no slot", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();
    harness.storage.conversations.setArchived(conversationId, true);

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "a" }))).toBe(
      "conversation_archived",
    );
    expect(harness.messagesOf(conversationId)).toEqual([]);

    harness.storage.conversations.setArchived(conversationId, false);
    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);
    expect(harness.messagesOf(conversationId)).toHaveLength(2);
  });

  it("rejects sends after shutdown", async () => {
    const harness = createHarness();
    const conversationId = harness.createConversation();

    await harness.service.shutdown();

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "a" }))).toBe(
      "shutting_down",
    );
    expect(harness.messagesOf(conversationId)).toEqual([]);
  });
});

describe("concurrency", () => {
  it("rejects a second send to a busy conversation and leaves the rows alone", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "first" });
    await harness.waitUntil(() => harness.eventsOf(runId).length >= 2);
    const rowsBefore = harness.messagesOf(conversationId).length;
    const eventsBefore = harness.events.length;

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "second" }))).toBe(
      "conversation_busy",
    );

    expect(harness.messagesOf(conversationId)).toHaveLength(rowsBefore);
    expect(harness.events).toHaveLength(eventsBefore);
  });

  it("runs different conversations side by side", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a")).enqueue(textScript("b"));
    const first = harness.createConversation();
    const second = harness.createConversation();
    harness.service.sendMessage({ conversationId: first, text: "one" });

    const { runId } = harness.service.sendMessage({ conversationId: second, text: "two" });
    await harness.waitUntil(() =>
      harness.eventsOf(runId).some((event) => event.type === "run.completed"),
    );

    expect(harness.messagesOf(second).map(storedText)).toEqual(["two", "b"]);
  });

  it("refuses a run beyond MAX_CONCURRENT_RUNS and writes nothing for it", () => {
    const harness = createHarness();
    for (let index = 0; index < MAX_CONCURRENT_RUNS; index += 1) {
      harness.provider.enqueue(stallingScript("x"));
      harness.service.sendMessage({ conversationId: harness.createConversation(), text: "go" });
    }
    const overflow = harness.createConversation();

    expect(
      sendCode(() => harness.service.sendMessage({ conversationId: overflow, text: "go" })),
    ).toBe("capacity_exceeded");

    expect(harness.messagesOf(overflow)).toEqual([]);
  });
});

describe("how a stream can end", () => {
  it("fails with malformed-response on a tool_calls finish", async () => {
    const harness = createHarness();
    harness.provider.enqueue([
      { type: "text-delta", text: "x" },
      { type: "done", finishReason: "tool_calls" },
    ]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("malformed-response");
    expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("failed");
  });

  it("fails with malformed-response on a finish reason outside the contract", async () => {
    // A gateway can send a value the typed contract does not list, such as content_filter.
    const unknownFinish = {
      type: "done",
      finishReason: "content_filter",
    } as unknown as ModelStreamEvent;
    const harness = createHarness({
      customProvider: signalIgnoringProvider([{ type: "text-delta", text: "x" }, unknownFinish]),
    });
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("malformed-response");
    expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("failed");
    expectRunEnded(harness.bus, runId);
  });

  it.each([[[]], [[""]]])("fails an answer without any text (chunks %j)", async (chunks) => {
    const harness = createHarness();
    harness.provider.enqueue(textScript(...chunks));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("malformed-response");
    expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("failed");
  });

  it("fails with malformed-response when the iterator ends without done or error", async () => {
    const harness = createHarness({
      customProvider: signalIgnoringProvider([{ type: "text-delta", text: "part" }]),
    });
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("malformed-response");
    expect(storedText(defined(harness.messagesOf(conversationId)[1]))).toBe("part");
  });

  it("fails with malformed-response when the script stops early", async () => {
    const harness = createHarness();
    harness.provider.enqueue([{ type: "text-delta", text: "part" }]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(findEvent(harness.eventsOf(runId), "run.failed").payload.error.code).toBe(
      "malformed-response",
    );
  });

  it("ignores tool-call events", async () => {
    const harness = createHarness();
    harness.provider.enqueue([
      { type: "tool-call-delta", toolCallId: "call_1", name: "x.y", argumentsDelta: "{" },
      { type: "tool-call-complete", toolCall: { id: "call_1", name: "x.y", arguments: {} } },
      { type: "text-delta", text: "answer" },
      { type: "done", finishReason: "stop" },
    ]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(expectSingleTerminal(harness.events, runId).map((event) => event.type)).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.message",
      "run.completed",
    ]);
  });

  it("fails with internal when the provider throws on the first read", async () => {
    const harness = createHarness();
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("internal");
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("failed");
  });

  it("fails with internal when the provider refuses an unsupported capability", async () => {
    const harness = createHarness({ providerOptions: { capabilities: { streaming: false } } });
    harness.provider.enqueue(textScript("x"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(findEvent(harness.eventsOf(runId), "run.failed").payload.error.code).toBe("internal");
  });
});

describe("output size", () => {
  it("splits a 40000 character chunk into deltas within the schema limit", async () => {
    const harness = createHarness();
    const text = "a".repeat(40_000);
    harness.provider.enqueue(textScript(text));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    const deltas = events.flatMap((event) =>
      event.type === "assistant.delta" ? [event.payload.text] : [],
    );
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((delta) => delta.length <= MAX_DELTA_TEXT_LENGTH)).toBe(true);
    expect(deltas.join("")).toBe(text);
    expect(storedText(defined(harness.messagesOf(conversationId)[1]))).toBe(text);
  });

  it("truncates output over the cap and completes with finishReason length", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("a".repeat(60_000), "b".repeat(60_000), "never"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.completed").payload.finishReason).toBe("length");
    const stored = harness.messagesOf(conversationId)[1];
    expect(stored?.status).toBe("complete");
    expect(storedText(defined(stored))).toHaveLength(MAX_ASSISTANT_TEXT_LENGTH);
    expect(findEvent(events, "assistant.message").payload.text).toHaveLength(
      MAX_ASSISTANT_TEXT_LENGTH,
    );
    expect(stored?.providerMetadata).toMatchObject({ finishReason: "length" });
    // Reading stops at the cap, so the usage event after it is never seen.
    expect(findEvent(events, "run.completed").payload.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("never cuts a surrogate pair at the cap", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 1), "\u{1F600}"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(storedText(defined(harness.messagesOf(conversationId)[1]))).toHaveLength(
      MAX_ASSISTANT_TEXT_LENGTH - 1,
    );
    expect(findEvent(harness.eventsOf(runId), "run.completed").payload.finishReason).toBe("length");
  });
});

describe("surrogate pairs across provider chunks", () => {
  async function runChunks(chunks: string[]) {
    const harness = createHarness();
    harness.provider.enqueue(textScript(...chunks));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);
    const events = expectSingleTerminal(harness.events, runId);
    return {
      events,
      stored: storedText(defined(harness.messagesOf(conversationId)[1])),
      deltas: events.flatMap((event) =>
        event.type === "assistant.delta" ? [event.payload.text] : [],
      ),
      message: findEvent(events, "assistant.message").payload.text,
    };
  }

  it("joins a pair split across two ordinary chunks", async () => {
    const { stored, deltas, message } = await runChunks(["ab\ud83d", "\ude00cd"]);

    expect(stored).toBe("ab\u{1f600}cd");
    expect(deltas.join("")).toBe(stored);
    expect(message).toBe(stored);
    expect(deltas.some(hasLoneSurrogate)).toBe(false);
  });

  it("drops a high surrogate left dangling at the end of the stream", async () => {
    const { stored, deltas, message } = await runChunks(["ab", "c\ud83d"]);

    expect(stored).toBe("abc");
    expect(deltas.join("")).toBe(stored);
    expect(message).toBe(stored);
  });

  it("never leaves a lone surrogate when the pair straddles the output cap", async () => {
    const { stored, deltas, message, events } = await runChunks([
      "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 1) + "\ud83d",
      "\ude00",
    ]);

    expect(hasLoneSurrogate(stored)).toBe(false);
    expect(stored).toHaveLength(MAX_ASSISTANT_TEXT_LENGTH - 1);
    expect(deltas.join("")).toBe(stored);
    expect(message).toBe(stored);
    expect(findEvent(events, "run.completed").payload.finishReason).toBe("length");
  });
});

describe("published text and stored text agree", () => {
  it("stores only the pieces that were published when the bus refuses the second piece", async () => {
    let deltasSeen = 0;
    const harness = createHarness({
      publishFault: (input) => {
        if (input.type !== "assistant.delta") return;
        deltasSeen += 1;
        if (deltasSeen === 2) throw new EventBusError("run_limit");
      },
    });
    harness.provider.enqueue(textScript("a".repeat(40_000)));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    const published = events.flatMap((event) =>
      event.type === "assistant.delta" ? [event.payload.text] : [],
    );
    expect(published).toHaveLength(1);
    const assistant = defined(harness.messagesOf(conversationId)[1]);
    expect(assistant.status).toBe("failed");
    expect(storedText(assistant)).toBe(published.join(""));
    expect(storedText(assistant)).toHaveLength(MAX_DELTA_TEXT_LENGTH);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("internal");
  });

  it("keeps a completed answer when closing the stream afterwards throws", async () => {
    const harness = createHarness({
      customProvider: throwingReturnProvider(
        [
          { type: "text-delta", text: "answer" },
          { type: "done", finishReason: "stop" },
          { type: "text-delta", text: "never read" },
        ],
        new Error(SECRET),
      ),
    });
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);
    await harness.waitUntil(() => harness.logs.some((line) => line.includes("closing")));

    expect(findEvent(expectSingleTerminal(harness.events, runId), "run.completed")).toBeDefined();
    expect(storedText(defined(harness.messagesOf(conversationId)[1]))).toBe("answer");
    expect(harness.logs.join("\n")).not.toContain(SECRET);
    expect(harness.unhandledRejections).toEqual([]);
  });
});
