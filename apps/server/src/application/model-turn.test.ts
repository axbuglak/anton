import { EventBusError } from "@anton/domain";
import type { ToolCall } from "@anton/domain";
import type { ModelStreamEvent } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { createModelTurn } from "./model-turn.js";
import type { RunPublisher } from "./run-event-publisher.js";
import { MAX_TOOL_CALLS_PER_TURN } from "./run-stream.js";
import { signalIgnoringProvider } from "./chat-test-harness.js";

const MESSAGE_ID = "msg_01TURN";
const quietLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child() {
    return quietLogger;
  },
};

function recordingPublisher(refuse = false): RunPublisher & { readonly deltas: string[] } {
  const deltas: string[] = [];
  const unused = (): void => undefined;
  return {
    deltas,
    started: unused,
    delta: (messageId, text, onPublished) => {
      if (refuse) throw new EventBusError("run_closed");
      expect(messageId).toBe(MESSAGE_ID);
      deltas.push(text);
      onPublished?.(text);
    },
    assistantMessage: unused,
    toolRequested: unused,
    toolStarted: unused,
    toolCompleted: unused,
    approvalRequired: unused,
    approvalDecided: unused,
    completed: unused,
    failed: unused,
    cancelled: unused,
  };
}

function toolCall(index: number): ModelStreamEvent {
  const call: ToolCall = { id: `call_${String(index)}`, name: "test.echo", arguments: {} };
  return { type: "tool-call-complete", toolCall: call };
}

function turnOf(events: readonly ModelStreamEvent[], publisher = recordingPublisher()) {
  const turn = createModelTurn({
    provider: signalIgnoringProvider(events),
    runId: "run_01TURN",
    publisher,
    logger: quietLogger,
  });
  return turn.run({
    request: { messages: [] },
    signal: new AbortController().signal,
    messageId: MESSAGE_ID,
  });
}

describe("createModelTurn", () => {
  it("returns the collected calls, the text and the usage on a tool_calls finish", async () => {
    const result = await turnOf([
      { type: "text-delta", text: "Let me look." },
      toolCall(1),
      toolCall(2),
      { type: "usage", usage: { inputTokens: 5, outputTokens: 1 } },
      { type: "done", finishReason: "tool_calls" },
    ]);

    expect(result).toMatchObject({
      kind: "tool_calls",
      text: "Let me look.",
      usage: { inputTokens: 5, outputTokens: 1 },
    });
    expect(result.kind === "tool_calls" && result.toolCalls.map((call) => call.id)).toEqual([
      "call_1",
      "call_2",
    ]);
  });

  it("streams deltas into the given message", async () => {
    const publisher = recordingPublisher();
    await turnOf(
      [
        { type: "text-delta", text: "a" },
        { type: "text-delta", text: "b" },
        { type: "done", finishReason: "stop" },
      ],
      publisher,
    );

    expect(publisher.deltas).toEqual(["a", "b"]);
  });

  it("ignores calls when the stream finishes with stop or length", async () => {
    const result = await turnOf([
      { type: "text-delta", text: "answer" },
      toolCall(1),
      { type: "done", finishReason: "stop" },
    ]);

    expect(result).toMatchObject({ kind: "answer", text: "answer", finishReason: "stop" });
  });

  it("treats a tool_calls finish without any call as malformed", async () => {
    const result = await turnOf([
      { type: "text-delta", text: "x" },
      { type: "done", finishReason: "tool_calls" },
    ]);

    expect(result).toMatchObject({ kind: "failed", error: { code: "malformed-response" } });
  });

  it("treats more calls than the cap as malformed", async () => {
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 1 }, (_, index) =>
      toolCall(index),
    );

    const result = await turnOf([...calls, { type: "done", finishReason: "tool_calls" }]);

    expect(result).toMatchObject({ kind: "failed", error: { code: "malformed-response" } });
  });

  it("accepts exactly the cap", async () => {
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, index) => toolCall(index));

    const result = await turnOf([...calls, { type: "done", finishReason: "tool_calls" }]);

    expect(result.kind).toBe("tool_calls");
  });

  it("reports producedOutput only when text or a call was seen", async () => {
    const silent = await turnOf([
      { type: "error", error: Object.assign(new Error("x"), { kind: "unavailable" }) as never },
    ]);
    const spoken = await turnOf([
      { type: "text-delta", text: "partial" },
      { type: "error", error: Object.assign(new Error("x"), { kind: "unavailable" }) as never },
    ]);

    expect(silent).toMatchObject({ kind: "failed", producedOutput: false });
    expect(spoken).toMatchObject({ kind: "failed", producedOutput: true, text: "partial" });
  });

  it("turns a refused event into an internal failure that must not be retried", async () => {
    const result = await turnOf(
      [
        { type: "text-delta", text: "x" },
        { type: "done", finishReason: "stop" },
      ],
      recordingPublisher(true),
    );

    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "internal" },
      producedOutput: true,
    });
  });
});
