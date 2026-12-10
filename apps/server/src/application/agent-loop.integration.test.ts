import { ToolPipelineError, createRealScheduler, createToolExecutor } from "@anton/agent-runtime";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import type { ToolExecutor } from "@anton/agent-runtime";
import type { AntonEvent, JsonValue, StoredMessage, ToolCall } from "@anton/domain";
import { AuthError, IbmGatewayProvider, UnavailableError } from "@anton/model-providers";
import type { FakeScript, HttpClient, ModelRequest } from "@anton/model-providers";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import { parseWireEvents } from "../sse/sse-test-client.test-support.js";
import { formatSseEvent } from "../sse/format-sse.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createManualTimeouts,
  defined,
  expectSingleTerminal,
  findEvent,
  storedText,
  textScript,
  useChatHarness,
} from "./chat-test-harness.js";
import type { ChatHarness, ChatHarnessOptions, ToolStackParts } from "./chat-test-harness.js";
import { reconcileInterruptedRuns } from "./reconcile-interrupted-runs.js";

// Real loop, real pipeline (registry, executor, default policy gate), real SQLite repositories.
// Only the model (a scripted fake provider), the clock and the retry timer are scripted.

const TEST_TIMEOUT_MS = 10_000;
const TOOL_TIMEOUT_MS = 5_000;
const SECRET_ARGUMENT = "ARG-SENTINEL-note-about-the-dentist";
const SECRET_RESULT = "RESULT-SENTINEL-private-body";
const SECRET_THROWN = "THROWN-SENTINEL-sk-test-1234";

const ECHO = "test.echo";
const HANG = "test.hang";
const THROWING = "test.throwing";
const SLOW = "test.slow";
const SLOW_TOOL_DURATION_MS = 2_000;

const createHarness = useChatHarness();

function buildToolStack(
  parts: ToolStackParts,
  options: { readonly executor?: (inner: ToolExecutor) => ToolExecutor } = {},
) {
  const registry = createToolRegistry();
  const common = { timeoutMs: TOOL_TIMEOUT_MS, permissions: [], risk: "low" } as const;
  registry.register(
    defineTool({
      ...common,
      id: ECHO,
      description: "Echoes the text.",
      input: z.strictObject({ text: z.string() }),
      execute: (input) => Promise.resolve({ echoed: input.text, secret: SECRET_RESULT }),
    }),
  );
  registry.register(
    defineTool({
      ...common,
      id: HANG,
      description: "Waits until the run is aborted.",
      input: z.strictObject({}),
      execute: (_input, context) =>
        new Promise<JsonValue>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => {
              reject(new Error(SECRET_THROWN));
            },
            { once: true },
          );
        }),
    }),
  );
  registry.register(
    defineTool({
      ...common,
      id: SLOW,
      description: "Takes a while, as far as the run clock can tell.",
      input: z.strictObject({}),
      execute: () => {
        parts.clock.advance(SLOW_TOOL_DURATION_MS);
        return Promise.resolve({ slow: true });
      },
    }),
  );
  registry.register(
    defineTool({
      ...common,
      id: THROWING,
      description: "Always throws.",
      input: z.strictObject({}),
      execute: () => Promise.reject(new TypeError(SECRET_THROWN)),
    }),
  );
  const executor = createToolExecutor({
    catalog: registry,
    executions: parts.repositories.toolExecutions,
    policy: createTestPolicy(),
    clock: parts.clock,
    ids: parts.ids,
    logger: parts.logger,
    scheduler: createRealScheduler(),
  });
  return { catalog: registry, executor: options.executor?.(executor) ?? executor };
}

function withTools(extra: ChatHarnessOptions = {}): ChatHarnessOptions {
  return { toolStack: (parts) => buildToolStack(parts), ...extra };
}

function call(name: string, args: Record<string, string> = {}, id = "call_1"): ToolCall {
  return { id, name, arguments: args };
}

/** A model turn that asks for tools, optionally with some words before. */
function toolCallsScript(calls: readonly ToolCall[], text = ""): FakeScript {
  return [
    ...(text === "" ? [] : [{ type: "text-delta", text } as const]),
    ...calls.map((toolCall) => ({ type: "tool-call-complete", toolCall }) as const),
    { type: "usage", usage: { inputTokens: 10, outputTokens: 4 } },
    { type: "done", finishReason: "tool_calls" },
  ];
}

async function sendAndWait(harness: ChatHarness, text = "Hi", conversationId?: string) {
  const conversation = conversationId ?? harness.createConversation();
  const { runId } = harness.service.sendMessage({ conversationId: conversation, text });
  await harness.waitForRun(runId);
  return { runId, conversationId: conversation };
}

function roles(rows: readonly StoredMessage[]): string[] {
  return rows.map((row) => `${row.message.role}:${row.status}`);
}

function eventTypes(events: readonly AntonEvent[]): string[] {
  return events.map((event) => event.type);
}

describe("a run without tools", () => {
  it("sends no tools, makes one model call and stores one assistant row", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("plain ", "answer"));

    const { runId, conversationId } = await sendAndWait(harness);

    expect(harness.provider.requests).toHaveLength(1);
    expect(harness.provider.requests[0]).not.toHaveProperty("tools");
    expect(roles(harness.messagesOf(conversationId))).toEqual([
      "user:complete",
      "assistant:complete",
    ]);
    expect(harness.transitionsOf(runId)).toEqual([
      "- -> received (accepted)",
      "received -> context_building (input_stored)",
      "context_building -> model_running (request_sent)",
      "model_running -> completed (answer_complete)",
    ]);
    expect(eventTypes(expectSingleTerminal(harness.events, runId))).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.delta",
      "assistant.message",
      "run.completed",
    ]);
  });
});

describe("a run with one tool call", { timeout: TEST_TIMEOUT_MS }, () => {
  async function runOneToolCall() {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(toolCallsScript([call(ECHO, { text: SECRET_ARGUMENT })], "Checking."))
      .enqueue(textScript("The ", "answer."));
    const sent = await sendAndWait(harness);
    return { harness, ...sent };
  }

  it("stores user, assistant with calls, tool result and the final answer in order", async () => {
    const { harness, conversationId } = await runOneToolCall();

    const rows = harness.messagesOf(conversationId);
    expect(roles(rows)).toEqual([
      "user:complete",
      "assistant:complete",
      "tool:complete",
      "assistant:complete",
    ]);
    expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3, 4]);
    const requestRound = defined(rows[1]).message;
    expect(requestRound).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "call_1", name: ECHO }],
    });
    expect(storedText(defined(rows[1]))).toBe("Checking.");
    const result = defined(rows[2]).message;
    expect(result).toMatchObject({ role: "tool", toolCallId: "call_1", isError: false });
    expect(storedText(defined(rows[2]))).toContain("untrusted");
    expect(storedText(defined(rows[2]))).toContain(SECRET_RESULT);
    expect(storedText(defined(rows[3]))).toBe("The answer.");
  });

  it("stores ids and statuses only in the metadata of the tool rows", async () => {
    const { harness, conversationId } = await runOneToolCall();

    const rows = harness.messagesOf(conversationId);
    expect(defined(rows[1]).providerMetadata).toMatchObject({
      finishReason: "tool_calls",
      round: 1,
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    expect(defined(rows[2]).providerMetadata).toMatchObject({
      callOrdinal: 1,
      outcome: "succeeded",
    });
    expect(defined(rows[3]).providerMetadata).toMatchObject({ finishReason: "stop" });
    expect(defined(rows[3]).providerMetadata).not.toHaveProperty("limitReached");
  });

  it("walks the run through the tool states with their reasons", async () => {
    const { harness, runId } = await runOneToolCall();

    expect(harness.transitionsOf(runId)).toEqual([
      "- -> received (accepted)",
      "received -> context_building (input_stored)",
      "context_building -> model_running (request_sent)",
      "model_running -> tool_policy_check (tool_calls_requested)",
      "tool_policy_check -> tool_running (tools_started)",
      "tool_running -> continuing_model (tools_finished)",
      "continuing_model -> completed (answer_complete)",
    ]);
  });

  it("records the call in tool_executions and sums usage over both rounds", async () => {
    const { harness, runId } = await runOneToolCall();

    const executions = harness.storage.toolExecutions.listByRun(runId);
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({
      toolId: ECHO,
      status: "succeeded",
      idempotencyKey: `${runId}:1`,
    });
    // Round 1 reported 10/4 and the final answer 3/2.
    expect(harness.runOf(runId)).toMatchObject({
      status: "completed",
      finishReason: "stop",
      usage: { inputTokens: 13, outputTokens: 6 },
    });
    const completed = findEvent(harness.eventsOf(runId), "run.completed");
    expect(completed.payload.usage).toEqual({ inputTokens: 13, outputTokens: 6 });
  });

  it("publishes the events in order, with the final message id on the terminal event", async () => {
    const { harness, runId, conversationId } = await runOneToolCall();

    const events = expectSingleTerminal(harness.events, runId);
    expect(eventTypes(events)).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.message",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "assistant.delta",
      "assistant.delta",
      "assistant.message",
      "run.completed",
    ]);
    const rows = harness.messagesOf(conversationId);
    const firstId = defined(rows[1]).id;
    const finalId = defined(rows[3]).id;
    expect(findEvent(events, "tool.requested").payload).toEqual({
      messageId: firstId,
      callOrdinal: 1,
      toolId: ECHO,
    });
    expect(findEvent(events, "tool.completed").payload).toMatchObject({
      callOrdinal: 1,
      toolId: ECHO,
      outcome: { status: "succeeded" },
    });
    expect(findEvent(events, "run.completed").payload.messageId).toBe(finalId);
    expect(harness.runOf(runId).assistantMessageId).toBe(firstId);
  });

  it("offers the tool in round 1 and sends its framed result back in round 2", async () => {
    const { harness } = await runOneToolCall();

    const [first, second] = harness.provider.requests;
    expect(first?.tools?.map((tool) => tool.name)).toContain(ECHO);
    const resultMessage = second?.messages.find((message) => message.role === "tool");
    expect(resultMessage).toMatchObject({ role: "tool", toolCallId: "call_1" });
    expect(second?.messages.at(-1)?.role).toBe("tool");
  });

  it("replays the tool events after any Last-Event-ID, in the SSE wire format", async () => {
    const { harness, runId } = await runOneToolCall();
    const all = harness.eventsOf(runId);

    for (const afterSeq of [0, 3, 4, 5, all.length - 1]) {
      const result = harness.bus.subscribe(
        runId,
        { onEvent: () => undefined, onClose: () => undefined },
        { afterSeq },
      );
      expect(result.status).toBe("subscribed");
      if (result.status !== "subscribed") continue;
      expect(result.replay.map((event) => event.seq)).toEqual(
        all.filter((event) => event.seq > afterSeq).map((event) => event.seq),
      );
      // The wire text parses back through the shared contract, tool events included.
      const wire = result.replay.map(formatSseEvent).join("");
      expect(parseWireEvents(wire)).toEqual(result.replay);
    }
  });

  it("keeps the arguments and results out of events and logs", async () => {
    const { harness, runId } = await runOneToolCall();

    const eventText = JSON.stringify(harness.eventsOf(runId));
    const logText = harness.logs.join("\n");
    for (const sentinel of [SECRET_ARGUMENT, SECRET_RESULT]) {
      expect(eventText).not.toContain(sentinel);
      expect(logText).not.toContain(sentinel);
    }
    // The transcript is where results belong.
    expect(harness.rawStoredText()).toContain(SECRET_RESULT);
    expect(JSON.stringify(harness.storage.toolExecutions.listByRun(runId))).not.toContain(
      SECRET_RESULT,
    );
  });

  it("re-sends the exchange of an earlier turn whole, in stored order, when tools are offered", async () => {
    const { harness, conversationId } = await runOneToolCall();
    harness.provider.enqueue(textScript("Second."));

    await sendAndWait(harness, "Next question", conversationId);

    const nextRequest = defined(harness.provider.requests.at(-1));
    expect(nextRequest.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    const callMessage = nextRequest.messages[2];
    const resultMessage = nextRequest.messages[3];
    expect(callMessage?.role === "assistant" && callMessage.toolCalls.length).toBe(1);
    expect(resultMessage?.role === "tool" && resultMessage.toolCallId).toBe("call_1");
  });
});

describe("tool calls the model gets wrong", { timeout: TEST_TIMEOUT_MS }, () => {
  it("reports an unknown tool and invalid arguments, then accepts the corrected call", async () => {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(toolCallsScript([call("test.made_up")], ""))
      .enqueue(toolCallsScript([{ id: "call_2", name: ECHO, arguments: { wrong: "1" } }]))
      .enqueue(toolCallsScript([call(ECHO, { text: "ok" }, "call_3")]))
      .enqueue(textScript("Done."));

    const { runId } = await sendAndWait(harness);

    const events = harness.eventsOf(runId);
    const outcomes = events.flatMap((event) =>
      event.type === "tool.completed" ? [event.payload.outcome.status] : [],
    );
    expect(outcomes).toEqual(["rejected", "rejected", "succeeded"]);
    // The made-up name is never echoed into an event.
    const requested = events.flatMap((event) =>
      event.type === "tool.requested" ? [event.payload.toolId] : [],
    );
    expect(requested).toEqual([null, ECHO, ECHO]);
    expect(JSON.stringify(harness.eventsOf(runId))).not.toContain("made_up");
    expect(harness.runOf(runId).status).toBe("completed");
    expect(
      harness.storage.toolExecutions.listByRun(runId).map((execution) => execution.status),
    ).toEqual(["rejected", "rejected", "succeeded"]);
  });

  it("returns a failing tool as an error result and lets the model answer", async () => {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(toolCallsScript([call(THROWING)]))
      .enqueue(textScript("Sorry, that failed."));

    const { runId, conversationId } = await sendAndWait(harness);

    const rows = harness.messagesOf(conversationId);
    expect(defined(rows[2]).message).toMatchObject({ role: "tool", isError: true });
    expect(harness.runOf(runId).status).toBe("completed");
    expect(harness.rawStoredText()).not.toContain(SECRET_THROWN);
    expect(harness.logs.join("\n")).not.toContain(SECRET_THROWN);
    expect(JSON.stringify(harness.eventsOf(runId))).not.toContain(SECRET_THROWN);
  });
});

describe("the request of the second round, as the gateway adapter sends it", () => {
  const GATEWAY_REPLY = JSON.stringify({
    choices: [{ finish_reason: "stop", message: { content: "ok" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });

  /** Runs the request through the real gateway mapper and returns the JSON body it would send. */
  async function wireBodyOf(request: ModelRequest): Promise<{
    messages: Array<Record<string, unknown>>;
  }> {
    let sent = "";
    const http: HttpClient = {
      post: (httpRequest) => {
        sent = httpRequest.body;
        return Promise.resolve({ status: 200, text: GATEWAY_REPLY, headers: { get: () => null } });
      },
      openStream: () => Promise.reject(new Error("not used")),
    };
    const gateway = new IbmGatewayProvider(
      {
        baseUrl: "https://gateway.test",
        apiKey: "sk-test-contract",
        model: "claude-sonnet-5-5",
        timeoutMs: 5_000,
        retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
      },
      { http },
    );
    await gateway.generate(request);
    return JSON.parse(sent) as { messages: Array<Record<string, unknown>> };
  }

  it("has tool_calls with null content, then one tool message per call and no orphan", async () => {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(
        toolCallsScript([call(ECHO, { text: "a" }, "call_1"), call(ECHO, { text: "b" }, "call_2")]),
      )
      .enqueue(textScript("Done."));
    await sendAndWait(harness);

    const secondRequest = defined(harness.provider.requests[1]);
    const { messages } = await wireBodyOf(secondRequest);

    const assistantIndex = messages.findIndex((message) => message["role"] === "assistant");
    const assistant = defined(messages[assistantIndex]);
    expect(assistant["content"]).toBeNull();
    const wireCalls = assistant["tool_calls"] as Array<{ id: string; type: string }>;
    expect(wireCalls.map((wireCall) => [wireCall.id, wireCall.type])).toEqual([
      ["call_1", "function"],
      ["call_2", "function"],
    ]);
    const toolMessages = messages.slice(assistantIndex + 1);
    expect(toolMessages.map((message) => message["role"])).toEqual(["tool", "tool"]);
    expect(toolMessages.map((message) => message["tool_call_id"])).toEqual(["call_1", "call_2"]);
    for (const message of toolMessages) {
      expect(typeof message["content"]).toBe("string");
    }
    expect(messages.slice(0, assistantIndex).map((message) => message["role"])).toEqual([
      "system",
      "user",
    ]);
  });
});

describe("limits", { timeout: TEST_TIMEOUT_MS }, () => {
  it("completes with limit_reached when the rounds run out, with a fixed notice", async () => {
    const harness = createHarness(withTools({ agentLimits: { maxToolRounds: 1 } }));
    harness.provider
      .enqueue(toolCallsScript([call(ECHO, { text: "a" })]))
      .enqueue(toolCallsScript([call(ECHO, { text: "b" }, "call_2")], "One more."));

    const { runId, conversationId } = await sendAndWait(harness);

    expect(harness.transitionsOf(runId).at(-1)).toBe(
      "continuing_model -> completed (limit_reached)",
    );
    expect(harness.runOf(runId)).toMatchObject({ status: "completed", finishReason: "stop" });
    const rows = harness.messagesOf(conversationId);
    const last = defined(rows.at(-1));
    expect(storedText(last)).toContain("One more.");
    expect(storedText(last)).toContain("limit of 1 tool rounds");
    expect(last.providerMetadata).toMatchObject({ limitReached: "max_tool_rounds" });
    expect(harness.storage.toolExecutions.listByRun(runId)).toHaveLength(1);
    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.completed").payload.messageId).toBe(last.id);
  });

  it("completes with limit_reached before running calls that exceed the executions limit", async () => {
    const harness = createHarness(withTools({ agentLimits: { maxToolExecutions: 1 } }));
    harness.provider.enqueue(
      toolCallsScript([call(ECHO, { text: "a" }), call(ECHO, { text: "b" }, "call_2")]),
    );

    const { runId, conversationId } = await sendAndWait(harness);

    expect(harness.runOf(runId).status).toBe("completed");
    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> completed (limit_reached)");
    expect(harness.storage.toolExecutions.listByRun(runId)).toHaveLength(0);
    const rows = harness.messagesOf(conversationId);
    expect(roles(rows)).toEqual(["user:complete", "assistant:complete"]);
    expect(storedText(defined(rows[1]))).toContain("limit of 1 tool executions");
    expect(defined(rows[1]).providerMetadata).toMatchObject({
      limitReached: "max_tool_executions",
    });
  });
});

describe("the wall-clock limit", { timeout: TEST_TIMEOUT_MS }, () => {
  it("stops between rounds with limit_reached and a fixed notice", async () => {
    const harness = createHarness(withTools({ agentLimits: { maxWallClockMs: 1_000 } }));
    harness.provider.enqueue(toolCallsScript([call(SLOW)], "Working."));

    const { runId, conversationId } = await sendAndWait(harness);

    expect(harness.provider.requests).toHaveLength(1);
    expect(harness.transitionsOf(runId).at(-1)).toBe(
      "continuing_model -> completed (limit_reached)",
    );
    expect(harness.runOf(runId)).toMatchObject({ status: "completed", finishReason: "stop" });
    const last = defined(harness.messagesOf(conversationId).at(-1));
    expect(storedText(last)).toBe(
      "I stopped because I reached the time limit of 1 seconds. What I have so far is above.",
    );
    expect(last.providerMetadata).toMatchObject({ limitReached: "max_wall_clock" });
    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.completed").payload.messageId).toBe(last.id);
  });
});

describe("cancel, shutdown and deadline", { timeout: TEST_TIMEOUT_MS }, () => {
  async function startHangingRun(options: ChatHarnessOptions = {}) {
    const harness = createHarness(withTools(options));
    harness.provider.enqueue(toolCallsScript([call(HANG)], "Starting."));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() =>
      harness.eventsOf(runId).some((event) => event.type === "tool.started"),
    );
    return { harness, runId, conversationId };
  }

  it("cancels mid-tool: no further model call, rows consistent, run cancelled", async () => {
    const { harness, runId, conversationId } = await startHangingRun();

    harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect(harness.provider.requests).toHaveLength(1);
    expect(harness.runOf(runId).status).toBe("cancelled");
    expect(harness.transitionsOf(runId).at(-1)).toBe("tool_running -> cancelled (user_cancel)");
    expect(roles(harness.messagesOf(conversationId))).toEqual([
      "user:complete",
      "assistant:complete",
      "tool:complete",
    ]);
    expect(
      harness.storage.toolExecutions.listByRun(runId).map((execution) => execution.status),
    ).toEqual(["cancelled"]);
    const events = expectSingleTerminal(harness.events, runId);
    expect(eventTypes(events).at(-1)).toBe("run.cancelled");
    // Between rounds nothing is open: the earlier round's message is complete and stays so.
    expect(findEvent(events, "run.cancelled").payload.messageId).toBeNull();
    expect(harness.logs.join("\n")).not.toContain(SECRET_THROWN);
  });

  it("cancels in the middle of a multi-call round: the third call never starts", async () => {
    const harness = createHarness(withTools());
    harness.provider.enqueue(
      toolCallsScript([
        call(ECHO, { text: "a" }, "call_1"),
        call(HANG, {}, "call_2"),
        call(ECHO, { text: "c" }, "call_3"),
      ]),
    );
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(
      () => harness.eventsOf(runId).filter((event) => event.type === "tool.started").length === 2,
    );

    harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect(harness.provider.requests).toHaveLength(1);
    expect(harness.runOf(runId).status).toBe("cancelled");
    // One row per call that started (the third has none), in call order.
    const executions = [...harness.storage.toolExecutions.listByRun(runId)].sort((left, right) =>
      left.idempotencyKey.localeCompare(right.idempotencyKey),
    );
    expect(executions.map((execution) => [execution.idempotencyKey, execution.status])).toEqual([
      [`${runId}:1`, "succeeded"],
      [`${runId}:2`, "cancelled"],
    ]);
    const rows = harness.messagesOf(conversationId);
    expect(roles(rows)).toEqual([
      "user:complete",
      "assistant:complete",
      "tool:complete",
      "tool:complete",
    ]);
    expect(
      rows.slice(2).map((row) => (row.message.role === "tool" ? row.message.toolCallId : "")),
    ).toEqual(["call_1", "call_2"]);
    const events = expectSingleTerminal(harness.events, runId);
    expect(events.filter((event) => event.type === "tool.started")).toHaveLength(2);
    expect(findEvent(events, "run.cancelled").payload.messageId).toBeNull();
  });

  it("cancels before the second model call and fails the open placeholder as cancelled", async () => {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(toolCallsScript([call(ECHO, { text: "a" })]))
      .enqueue([{ type: "text-delta", text: "partial" }, { type: "stall" }]);
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() =>
      harness
        .eventsOf(runId)
        .some(
          (event) => event.type === "assistant.delta" && harness.provider.requests.length === 2,
        ),
    );

    harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect(roles(harness.messagesOf(conversationId))).toEqual([
      "user:complete",
      "assistant:complete",
      "tool:complete",
      "assistant:cancelled",
    ]);
    const placeholder = defined(harness.messagesOf(conversationId).at(-1));
    expect(storedText(placeholder)).toBe("partial");
    expect(harness.transitionsOf(runId).at(-1)).toBe("continuing_model -> cancelled (user_cancel)");
    // The open message is the one that stops, and the terminal event names exactly it.
    expect(findEvent(harness.eventsOf(runId), "run.cancelled").payload.messageId).toBe(
      placeholder.id,
    );
  });

  it("settles a shutdown during a tool as cancelled by server_shutdown", async () => {
    const { harness, runId } = await startHangingRun();

    await harness.service.shutdown();

    expect(harness.transitionsOf(runId).at(-1)).toBe("tool_running -> cancelled (server_shutdown)");
    expectSingleTerminal(harness.events, runId);
  });

  it("fails the run on the deadline with a retryable timeout while a tool hangs", async () => {
    const timeouts = createManualTimeouts();
    const { harness, runId } = await startHangingRun({ scheduleTimeout: timeouts.schedule });

    timeouts.fireAll();
    await harness.waitForRun(runId);

    expect(harness.transitionsOf(runId).at(-1)).toBe("tool_running -> failed (deadline_exceeded)");
    expect(harness.runOf(runId)).toMatchObject({ status: "failed", errorCode: "timeout" });
    const failed = findEvent(harness.eventsOf(runId), "run.failed");
    expect(failed.payload.error).toMatchObject({ code: "timeout", retryable: true });
    expect(failed.payload.messageId).toBeNull();
  });
});

describe("failures inside the loop", { timeout: TEST_TIMEOUT_MS }, () => {
  it("fails the run on a provider error after a tool ran and keeps the completed rows", async () => {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(toolCallsScript([call(ECHO, { text: "a" })]))
      .enqueue([{ type: "error", error: new AuthError("no key") }]);

    const { runId, conversationId } = await sendAndWait(harness);

    expect(roles(harness.messagesOf(conversationId))).toEqual([
      "user:complete",
      "assistant:complete",
      "tool:complete",
      "assistant:failed",
    ]);
    expect(harness.transitionsOf(runId).at(-1)).toBe("continuing_model -> failed (provider_error)");
    expect(harness.runOf(runId)).toMatchObject({
      status: "failed",
      errorCode: "auth",
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    expectSingleTerminal(harness.events, runId);
  });

  it("retries a transient error before any output, once, then answers", async () => {
    const retries = createManualTimeouts();
    const harness = createHarness({
      agentLimits: { maxTransientRetries: 1 },
      scheduleRetry: retries.schedule,
    });
    harness.provider
      .enqueue([{ type: "error", error: new UnavailableError("down") }])
      .enqueue(textScript("Back."));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "hi" });
    await harness.waitUntil(() => retries.pending() === 1);
    retries.fireAll();
    await harness.waitForRun(runId);

    expect(harness.runOf(runId).status).toBe("completed");
    expect(harness.provider.requests).toHaveLength(2);
    expect(roles(harness.messagesOf(conversationId))).toEqual([
      "user:complete",
      "assistant:complete",
    ]);
  });

  it("cancels during the retry wait: no further model call and a cancelled run", async () => {
    const retries = createManualTimeouts();
    const harness = createHarness({
      agentLimits: { maxTransientRetries: 1 },
      scheduleRetry: retries.schedule,
    });
    harness.provider
      .enqueue([{ type: "error", error: new UnavailableError("down") }])
      .enqueue(textScript("Never sent."));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "hi" });
    await harness.waitUntil(() => retries.pending() === 1);

    harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect(harness.provider.requests).toHaveLength(1);
    expect(harness.runOf(runId).status).toBe("cancelled");
    expect(retries.pending()).toBe(0);
    expect(roles(harness.messagesOf(conversationId))).toEqual([
      "user:complete",
      "assistant:cancelled",
    ]);
    const placeholder = defined(harness.messagesOf(conversationId).at(-1));
    expect(findEvent(harness.eventsOf(runId), "run.cancelled").payload.messageId).toBe(
      placeholder.id,
    );
  });

  it("fails with internal_error when the pipeline cannot record a call", async () => {
    const harness = createHarness({
      toolStack: (parts) =>
        buildToolStack(parts, {
          executor: () => ({
            execute: () => Promise.reject(new ToolPipelineError("intent_not_recorded")),
            executeOrPause: () => Promise.reject(new ToolPipelineError("intent_not_recorded")),
          }),
        }),
    });
    harness.provider.enqueue(toolCallsScript([call(ECHO, { text: "a" })]));

    const { runId, conversationId } = await sendAndWait(harness);

    expect(harness.transitionsOf(runId).at(-1)).toBe("tool_running -> failed (internal_error)");
    expect(harness.runOf(runId)).toMatchObject({ status: "failed", errorCode: "internal" });
    expect(harness.messagesOf(conversationId).map((row) => row.status)).not.toContain("streaming");
  });

  it("fails with internal_error when the round cannot be stored", async () => {
    const harness = createHarness({
      ...withTools(),
      repositoryFaults: {
        transitionStatus: (change) => {
          const metadata = change.providerMetadata;
          if (metadata !== null && metadata?.["finishReason"] === "tool_calls") {
            throw new Error("disk full");
          }
        },
      },
    });
    harness.provider.enqueue(toolCallsScript([call(ECHO, { text: "a" })]));

    const { runId, conversationId } = await sendAndWait(harness);

    expect(harness.runOf(runId)).toMatchObject({ status: "failed", errorCode: "internal" });
    expect(harness.storage.toolExecutions.listByRun(runId)).toHaveLength(0);
    expect(harness.messagesOf(conversationId).map((row) => row.status)).not.toContain("streaming");
    expectSingleTerminal(harness.events, runId);
  });
});

describe("recovery after a crash in the middle of a loop", { timeout: TEST_TIMEOUT_MS }, () => {
  it("interrupts the run and its tool call, fails the placeholder and accepts a new message", async () => {
    const harness = createHarness(withTools());
    const conversationId = harness.createConversation();
    const { storage } = harness;
    const user = storage.messages.append({
      conversationId,
      message: { role: "user", content: [{ type: "text", text: "go" }] },
      status: "complete",
    });
    const run = storage.runs.create({
      id: "run_01CRASHED",
      conversationId,
      providerId: "fake",
      modelId: null,
    });
    const placeholder = storage.messages.append({
      conversationId,
      message: { role: "assistant", content: [], toolCalls: [] },
      status: "streaming",
    });
    let status = run.status;
    for (const next of [
      "context_building",
      "model_running",
      "tool_policy_check",
      "tool_running",
    ] as const) {
      storage.runs.transition(run.id, {
        expected: status,
        next,
        reason: "request_sent",
        ...(next === "context_building" ? { userMessageId: user.id } : {}),
        ...(next === "model_running" ? { assistantMessageId: placeholder.id } : {}),
      });
      status = next;
    }
    storage.toolExecutions.begin({
      id: "exec_01CRASHED",
      runId: run.id,
      idempotencyKey: `${run.id}:1`,
      toolId: ECHO,
      argumentsHash: "a".repeat(64),
    });

    reconcileInterruptedRuns(storage, { ...noopLogger });

    expect(harness.runOf(run.id).status).toBe("interrupted");
    expect(storage.toolExecutions.get("exec_01CRASHED")?.status).toBe("interrupted");
    expect(harness.messagesOf(conversationId).at(-1)?.status).toBe("failed");
    harness.provider.enqueue(textScript("Fresh start."));
    const next = await sendAndWait(harness, "again", conversationId);
    expect(harness.runOf(next.runId).status).toBe("completed");
  });
});

const noopLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child() {
    return noopLogger;
  },
};
