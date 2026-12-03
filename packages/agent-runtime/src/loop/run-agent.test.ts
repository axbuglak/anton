import { ToolPipelineError } from "../tool-execution/contracts.js";
import type { ToolCallScope } from "../tool-execution/contracts.js";
import { describe, expect, it, vi } from "vitest";
import { rejectedResult, resultWithOutcome, succeededResult } from "../testing/in-memory-ports.js";
import {
  INITIAL_MESSAGE_ID,
  answerTurn,
  call,
  createLoopHarness,
  isSettleable,
  toolCallsTurn,
  transitionTargets,
} from "../testing/loop-harness.js";
import type { LoopHarness } from "../testing/loop-harness.js";
import { buildLimitNotice } from "./limit-notice.js";
import { RETRY_DELAY_MS } from "./limits.js";
import type { LoopOutcome } from "./types.js";

const SENTINEL = "SENTINEL-sk-test-123";
const RETRYABLE = {
  code: "unavailable",
  message: "The model service is not available right now.",
  retryable: true,
} as const;
const NOT_RETRYABLE = { ...RETRYABLE, retryable: false } as const;

function failedTurn(
  options: { retryable?: boolean; producedOutput?: boolean; text?: string } = {},
) {
  return {
    kind: "failed" as const,
    text: options.text ?? "",
    error: options.retryable === true ? RETRYABLE : NOT_RETRYABLE,
    producedOutput: options.producedOutput ?? false,
    usage: null,
  };
}

/** The run state is somewhere the server can settle the outcome from. */
function expectSettleable(harness: LoopHarness, outcome: LoopOutcome): void {
  expect(isSettleable(harness, outcome)).toBe(true);
}

function expectKind<TKind extends LoopOutcome["kind"]>(
  outcome: LoopOutcome,
  kind: TKind,
): Extract<LoopOutcome, { kind: TKind }> {
  expect(outcome.kind).toBe(kind);
  return outcome as Extract<LoopOutcome, { kind: TKind }>;
}

describe("runAgent: a run without tool calls", () => {
  it("sends no `tools` key when the catalog offers nothing, and answers in one call", async () => {
    const h = createLoopHarness({ turns: [answerTurn("Hi there")], toolIds: [] });

    const outcome = expectKind(await h.run(), "completed");

    expect(h.turn.calls).toHaveLength(1);
    const request = h.turn.calls[0]?.request;
    expect(request !== undefined && "tools" in request).toBe(false);
    expect(request?.messages).toEqual(h.input.messages);
    expect(outcome).toMatchObject({
      text: "Hi there",
      finishReason: "stop",
      limit: null,
      finalMessageId: INITIAL_MESSAGE_ID,
      usage: null,
    });
    expect(h.runState.transitions).toEqual([]);
    expect(h.transcript.entries).toEqual([]);
    expect(h.events.events).toEqual([]);
    expect(h.executor.calls).toHaveLength(0);
    expectSettleable(h, outcome);
  });

  it("passes the open message id and the signal to the turn", async () => {
    const controller = new AbortController();
    const h = createLoopHarness({
      turns: [answerTurn()],
      signal: controller.signal,
      toolIds: [],
    });
    await h.run();
    expect(h.turn.calls[0]?.messageId).toBe(INITIAL_MESSAGE_ID);
    expect(h.turn.calls[0]?.signal).toBe(controller.signal);
  });

  it("passes a length finish reason through", async () => {
    const h = createLoopHarness({
      turns: [{ kind: "answer", text: "cut", finishReason: "length", usage: null }],
    });
    expect(expectKind(await h.run(), "completed").finishReason).toBe("length");
  });

  it("offers the catalog tools in the request", async () => {
    const h = createLoopHarness({ turns: [answerTurn()], toolIds: ["b.tool", "a.tool"] });
    await h.run();
    expect(h.turn.calls[0]?.request.tools?.map((tool) => tool.name)).toEqual(["a.tool", "b.tool"]);
  });

  it("copies the input history: the caller's array is never changed", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), answerTurn()],
    });
    const before = [...h.input.messages];
    await h.run();
    expect(h.input.messages).toEqual(before);
  });
});

describe("runAgent: tool rounds", () => {
  it("runs one tool and sends its result back to the model", async () => {
    const h = createLoopHarness({
      turns: [
        toolCallsTurn([call("c1")], "Let me check.", { inputTokens: 1, outputTokens: 2 }),
        answerTurn("Done"),
      ],
    });

    const outcome = expectKind(await h.run(), "completed");

    expect(outcome.text).toBe("Done");
    expect(outcome.finalMessageId).toBe("msg_open_1");
    expect(h.turn.calls[1]?.messageId).toBe("msg_open_1");
    const secondMessages = h.turn.calls[1]?.request.messages ?? [];
    expect(secondMessages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(secondMessages[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Let me check." }],
      toolCalls: [call("c1")],
    });
    expect(secondMessages[2]).toMatchObject({ role: "tool", toolCallId: "c1" });
    expect(transitionTargets(h)).toEqual(["tool_policy_check", "tool_running", "continuing_model"]);
    expect(h.runState.transitions.map((t) => t.reason)).toEqual([
      "tool_calls_requested",
      "tools_started",
      "tools_finished",
    ]);
    expectSettleable(h, outcome);
  });

  it("persists the round, the results in call order and the next placeholder, in order", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1"), call("c2")], "T"), answerTurn()],
    });
    await h.run();

    expect(h.transcript.entries.map((entry) => entry.kind)).toEqual([
      "round",
      "result",
      "result",
      "open",
    ]);
    const [round, first, second] = h.transcript.entries;
    expect(round).toMatchObject({
      messageId: INITIAL_MESSAGE_ID,
      text: "T",
      meta: { round: 1, usage: null },
    });
    expect(first).toMatchObject({
      meta: { callOrdinal: 1, status: "succeeded", executionId: "exec_c1" },
    });
    expect(second).toMatchObject({ meta: { callOrdinal: 2, executionId: "exec_c2" } });
  });

  it("orders events, rows and run states across ports", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")], "T"), answerTurn()] });
    await h.run();
    expect(h.journal).toEqual([
      "turn.run msg_initial",
      "transcript.round msg_initial calls=1",
      "event.assistantMessage msg_initial",
      "state tool_policy_check",
      "state tool_running",
      "event.toolRequested 1",
      "event.toolStarted 1",
      "executor.execute c1",
      "transcript.result c1 ordinal=1",
      "event.toolCompleted 1",
      "state continuing_model",
      "transcript.open msg_open_1",
      "turn.run msg_open_1",
    ]);
  });

  it("emits requested, started and completed for each call in order", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1"), call("c2")]), answerTurn()] });
    await h.run();
    expect(
      h.events.events.map(
        (event) => `${event.type}:${String("callOrdinal" in event ? event.callOrdinal : "-")}`,
      ),
    ).toEqual([
      "toolRequested:1",
      "toolStarted:1",
      "toolCompleted:1",
      "toolRequested:2",
      "toolStarted:2",
      "toolCompleted:2",
    ]);
    expect(h.events.events[0]).toMatchObject({
      messageId: INITIAL_MESSAGE_ID,
      toolId: "test.echo",
    });
  });

  it("emits assistantMessage only for non-empty round text", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")], ""), answerTurn()] });
    await h.run();
    expect(h.events.events.some((event) => event.type === "assistantMessage")).toBe(false);
  });

  it("keeps the text of a round that also asked for tools", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")], "Checking"), answerTurn()] });
    await h.run();
    expect(h.events.events[0]).toEqual({
      type: "assistantMessage",
      messageId: INITIAL_MESSAGE_ID,
      text: "Checking",
    });
  });

  it("chains two tool rounds", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), toolCallsTurn([call("c2")]), answerTurn("Final")],
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.finalMessageId).toBe("msg_open_2");
    expect(h.executor.calls.map((entry) => entry.scope.callOrdinal)).toEqual([1, 2]);
    expect(h.turn.calls[2]?.request.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(transitionTargets(h)).toEqual([
      "tool_policy_check",
      "tool_running",
      "continuing_model",
      "tool_policy_check",
      "tool_running",
      "continuing_model",
    ]);
  });

  it("sends a rejected call back as an error result and lets the model correct it", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), toolCallsTurn([call("c2")]), answerTurn("ok")],
      executorSteps: [(c) => rejectedResult(c, "invalid_arguments"), (c) => succeededResult(c)],
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.text).toBe("ok");
    const toolMessages = h.turn.calls[2]?.request.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toMatchObject([
      { toolCallId: "c1", isError: true },
      { toolCallId: "c2", isError: false },
    ]);
    expect(h.events.events.filter((event) => event.type === "toolCompleted")).toMatchObject([
      { outcome: { status: "rejected", reason: "invalid_arguments" } },
      { outcome: { status: "succeeded" } },
    ]);
  });

  it("reports a tool the catalog does not know with a null tool id and lets the pipeline answer", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1", "nope.tool")]), answerTurn()],
      executorSteps: [(c) => rejectedResult(c, "unknown_tool")],
    });
    await h.run();
    expect(h.events.events[0]).toMatchObject({ type: "toolRequested", toolId: null });
    expect(h.events.events[1]).toMatchObject({ type: "toolStarted", toolId: null });
    expect(h.executor.calls).toHaveLength(1);
  });

  it("reports a null tool id for a registered tool that was not offered this round", async () => {
    const h = createLoopHarness({
      toolIds: ["test.echo"],
      unofferedToolIds: ["test.hidden"],
      turns: [toolCallsTurn([call("c1", "test.hidden")]), answerTurn()],
      executorSteps: [(c) => rejectedResult(c, "permission_denied")],
    });
    await h.run();
    expect(h.events.events[0]).toMatchObject({ type: "toolRequested", toolId: null });
    expect(h.events.events[1]).toMatchObject({ type: "toolStarted", toolId: null });
    expect(h.events.events.find((event) => event.type === "toolCompleted")).toMatchObject({
      toolId: null,
    });
  });

  it("measures the duration of each call with the injected clock", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")]), answerTurn()] });
    const execute = h.deps.executor.execute.bind(h.deps.executor);
    h.deps.executor.execute = (c, scope) => {
      h.clock.advance(250);
      return execute(c, scope);
    };
    await h.run();
    const completed = h.events.events.find((event) => event.type === "toolCompleted");
    expect(completed).toMatchObject({ durationMs: 250 });
  });

  it("never reports a negative duration when the clock goes backwards", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")]), answerTurn()] });
    const original = h.executor.execute.bind(h.executor);
    h.deps.executor.execute = async (c, scope) => {
      h.clock.advance(-5000);
      return original(c, scope);
    };
    await h.run();
    const completed = h.events.events.find((event) => event.type === "toolCompleted");
    expect(completed).toMatchObject({ durationMs: 0 });
  });
});

describe("runAgent: tool call scope", () => {
  it("builds a scope per call with the offered ids, the granted set and one shared budget", async () => {
    const granted = new Set(["note.read"] as const);
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1"), call("c2")]), toolCallsTurn([call("c3")]), answerTurn()],
      toolIds: ["test.echo", "test.other"],
      grantedPermissions: granted as never,
    });
    await h.run();

    const scopes: ToolCallScope[] = h.executor.calls.map((entry) => entry.scope);
    expect(scopes.map((scope) => scope.callOrdinal)).toEqual([1, 2, 3]);
    for (const scope of scopes) {
      expect(scope.runId).toBe("run_test");
      expect(scope.conversationId).toBe("conv_test");
      expect(scope.signal).toBe(h.input.signal);
      expect(scope.grantedPermissions).toBe(h.deps.grantedPermissions);
      expect([...scope.offeredToolIds].sort()).toEqual(["test.echo", "test.other"]);
      expect(scope.resultBudget).toBe(scopes[0]?.resultBudget);
    }
  });

  it("creates a fresh budget of the configured size for each run", async () => {
    const make = async () => {
      const h = createLoopHarness({
        turns: [toolCallsTurn([call("c1")]), answerTurn()],
        deps: { resultBudgetChars: 1234 },
      });
      await h.run();
      return h.executor.calls[0]?.scope.resultBudget;
    };
    const first = await make();
    const second = await make();
    expect(first).not.toBe(second);
    expect(first?.remaining()).toBe(1234);
  });

  it("never reuses a call ordinal across rounds", async () => {
    const h = createLoopHarness({
      turns: [
        toolCallsTurn([call("c1"), call("c2")]),
        toolCallsTurn([call("c3")]),
        toolCallsTurn([call("c4"), call("c5")]),
        answerTurn(),
      ],
      limits: { maxToolExecutions: 10 },
    });
    await h.run();
    const ordinals = h.executor.calls.map((entry) => entry.scope.callOrdinal);
    expect(ordinals).toEqual([1, 2, 3, 4, 5]);
    const completed = h.events.events.filter((event) => event.type === "toolCompleted");
    expect(completed.map((event) => event.callOrdinal)).toEqual(ordinals);
  });
});

describe("runAgent: limits", () => {
  it("stops at the round limit, keeping the model's last words and a fixed notice", async () => {
    const h = createLoopHarness({
      limits: { maxToolRounds: 1 },
      turns: [toolCallsTurn([call("c1")]), toolCallsTurn([call("c2")], SENTINEL)],
    });

    const outcome = expectKind(await h.run(), "completed");

    const notice = buildLimitNotice("max_tool_rounds", h.deps.limits);
    expect(outcome.limit).toBe("max_tool_rounds");
    expect(outcome.text).toBe(`${SENTINEL}\n\n${notice}`);
    expect(outcome.finishReason).toBe("stop");
    expect(outcome.finalMessageId).toBe("msg_open_1");
    expect(h.executor.calls).toHaveLength(1);
    // The refused round is not persisted: one round row, one result row, one placeholder.
    expect(h.transcript.entries.map((entry) => entry.kind)).toEqual(["round", "result", "open"]);
    expect(h.turn.calls).toHaveLength(2);
    expectSettleable(h, outcome);
  });

  it("stops at the execution limit before persisting the calls that would exceed it", async () => {
    const h = createLoopHarness({
      limits: { maxToolExecutions: 1 },
      turns: [toolCallsTurn([call("c1"), call("c2")], "words")],
    });

    const outcome = expectKind(await h.run(), "completed");

    expect(outcome.limit).toBe("max_tool_executions");
    expect(outcome.text).toBe(`words\n\n${buildLimitNotice("max_tool_executions", h.deps.limits)}`);
    expect(outcome.finalMessageId).toBe(INITIAL_MESSAGE_ID);
    expect(h.transcript.entries).toEqual([]);
    expect(h.executor.calls).toHaveLength(0);
    expect(h.events.events).toEqual([]);
    expect(h.runState.transitions).toEqual([]);
    expectSettleable(h, outcome);
  });

  it("counts executions across rounds", async () => {
    const h = createLoopHarness({
      limits: { maxToolExecutions: 2 },
      turns: [toolCallsTurn([call("c1")]), toolCallsTurn([call("c2"), call("c3")])],
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.limit).toBe("max_tool_executions");
    expect(h.executor.calls).toHaveLength(1);
  });

  it("stops at the wall-clock limit before the first model call", async () => {
    const h = createLoopHarness({
      limits: { maxWallClockMs: 1000 },
      turns: [answerTurn()],
      input: { startedAtMs: Date.parse("2026-12-03T09:59:59.000Z") },
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.limit).toBe("max_wall_clock");
    expect(outcome.text).toBe(buildLimitNotice("max_wall_clock", h.deps.limits));
    expect(outcome.finalMessageId).toBe(INITIAL_MESSAGE_ID);
    expect(h.turn.calls).toHaveLength(0);
  });

  it("stops at the wall-clock limit between rounds without calling the model again", async () => {
    const h = createLoopHarness({
      limits: { maxWallClockMs: 1000 },
      turns: [toolCallsTurn([call("c1")]), answerTurn()],
    });
    h.deps.executor.execute = (c) => {
      h.clock.advance(1000);
      return Promise.resolve(succeededResult(c));
    };
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.limit).toBe("max_wall_clock");
    expect(outcome.text).toBe(buildLimitNotice("max_wall_clock", h.deps.limits));
    expect(outcome.finalMessageId).toBe("msg_open_1");
    expect(h.turn.calls).toHaveLength(1);
    expectSettleable(h, outcome);
  });

  it("stops at the wall-clock limit inside tool_running: pending calls get no rows", async () => {
    const h = createLoopHarness({
      limits: { maxWallClockMs: 1000 },
      turns: [toolCallsTurn([call("c1"), call("c2")])],
    });
    h.deps.executor.execute = (c) => {
      h.clock.advance(1000);
      return Promise.resolve(succeededResult(c));
    };
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.limit).toBe("max_wall_clock");
    expect(h.transcript.entries.filter((entry) => entry.kind === "result")).toHaveLength(1);
    expect(h.events.events.filter((event) => event.type === "toolRequested")).toHaveLength(1);
    expect(transitionTargets(h)).toEqual(["tool_policy_check", "tool_running", "continuing_model"]);
    expect(outcome.finalMessageId).toBe("msg_open_1");
    expectSettleable(h, outcome);
  });

  it("stops at the wall-clock limit before the first call of a stored round", async () => {
    const h = createLoopHarness({
      limits: { maxWallClockMs: 1000 },
      turns: [
        () => {
          h.clock.advance(1000);
          return toolCallsTurn([call("c1")]);
        },
      ],
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.limit).toBe("max_wall_clock");
    expect(h.executor.calls).toHaveLength(0);
    expect(h.transcript.entries.map((entry) => entry.kind)).toEqual(["round", "open"]);
    expectSettleable(h, outcome);
  });

  it("builds the notice from fixed words and numbers, never from model or tool text", async () => {
    const h = createLoopHarness({
      limits: { maxToolRounds: 1 },
      turns: [
        toolCallsTurn([call("c1", "test.echo")], SENTINEL),
        toolCallsTurn([{ id: "c2", name: "test.echo", arguments: { text: SENTINEL } }], SENTINEL),
      ],
      executorSteps: [(c) => ({ ...succeededResult(c, SENTINEL) })],
    });
    const outcome = expectKind(await h.run(), "completed");
    const notice = buildLimitNotice("max_tool_rounds", h.deps.limits);
    expect(notice).not.toContain(SENTINEL);
    expect(notice).toBe(
      "I stopped because I reached the limit of 1 tool rounds. What I have so far is above.",
    );
    expect(outcome.text.endsWith(notice)).toBe(true);
  });

  it("trims the model's words, never the notice, to the text cap", async () => {
    const h = createLoopHarness({
      limits: { maxToolRounds: 1 },
      deps: { maxTextChars: 200 },
      turns: [toolCallsTurn([call("c1")]), toolCallsTurn([call("c2")], "x".repeat(5000))],
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.text).toHaveLength(200);
    expect(outcome.text.endsWith(buildLimitNotice("max_tool_rounds", h.deps.limits))).toBe(true);
  });

  it("rejects invalid limits before touching any port", async () => {
    const h = createLoopHarness({ turns: [answerTurn()], limits: { maxToolRounds: 0 } });
    await expect(h.run()).rejects.toThrow(RangeError);
    expect(h.turn.calls).toHaveLength(0);
    expect(h.journal).toEqual([]);
  });
});

describe("runAgent: cancellation", () => {
  it("returns cancelled before the first call when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const h = createLoopHarness({ turns: [answerTurn()], signal: controller.signal });
    const outcome = expectKind(await h.run(), "cancelled");
    expect(outcome.openMessageId).toBe(INITIAL_MESSAGE_ID);
    expect(h.turn.calls).toHaveLength(0);
  });

  it("returns what the turn streamed when the turn itself was cancelled", async () => {
    const h = createLoopHarness({ turns: [{ kind: "cancelled", text: "partial" }] });
    const outcome = expectKind(await h.run(), "cancelled");
    expect(outcome).toMatchObject({ text: "partial", openMessageId: INITIAL_MESSAGE_ID });
  });

  it("stores nothing when a cancel arrives between the model answer and the round", async () => {
    const controller = new AbortController();
    const h = createLoopHarness({
      signal: controller.signal,
      turns: [
        () => {
          controller.abort();
          return toolCallsTurn([call("c1")], "words");
        },
      ],
    });
    const outcome = expectKind(await h.run(), "cancelled");
    expect(outcome).toMatchObject({ text: "words", openMessageId: INITIAL_MESSAGE_ID });
    expect(h.transcript.entries).toEqual([]);
    expect(h.executor.calls).toHaveLength(0);
  });

  it("starts no further tool after a cancel in the middle of a round", async () => {
    const controller = new AbortController();
    const h = createLoopHarness({
      signal: controller.signal,
      turns: [toolCallsTurn([call("c1"), call("c2"), call("c3")]), answerTurn()],
      executorSteps: [
        (c) => {
          controller.abort();
          return succeededResult(c);
        },
      ],
    });

    const outcome = expectKind(await h.run(), "cancelled");

    expect(h.executor.calls).toHaveLength(1);
    expect(h.transcript.entries.filter((entry) => entry.kind === "result")).toHaveLength(1);
    expect(h.events.events.filter((event) => event.type === "toolStarted")).toHaveLength(1);
    expect(h.turn.calls).toHaveLength(1);
    expect(outcome.openMessageId).toBeNull();
    expect(h.runState.status).toBe("tool_running");
    expectSettleable(h, outcome);
  });

  it("starts no tool when the cancel lands after the round was stored", async () => {
    const controller = new AbortController();
    const h = createLoopHarness({
      signal: controller.signal,
      turns: [toolCallsTurn([call("c1")], "words"), answerTurn()],
    });
    h.deps.events.assistantMessage = () => {
      controller.abort();
    };
    expectKind(await h.run(), "cancelled");
    expect(h.executor.calls).toHaveLength(0);
    expect(h.events.events.some((event) => event.type === "toolStarted")).toBe(false);
    expect(h.transcript.entries.filter((entry) => entry.kind === "result")).toHaveLength(0);
  });

  it("returns cancelled when the executor reports a cancelled call", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1"), call("c2")]), answerTurn()],
      executorSteps: [(c) => resultWithOutcome(c, { status: "cancelled" })],
    });
    expectKind(await h.run(), "cancelled");
    expect(h.executor.calls).toHaveLength(1);
    expect(h.transcript.entries.filter((entry) => entry.kind === "result")).toHaveLength(1);
  });

  it("cancels the retry wait and returns cancelled", async () => {
    const controller = new AbortController();
    const h = createLoopHarness({
      signal: controller.signal,
      limits: { maxTransientRetries: 1 },
      turns: [failedTurn({ retryable: true }), answerTurn()],
    });
    const running = h.run();
    await vi.waitFor(() => {
      expect(h.scheduler.pendingCount()).toBe(1);
    });
    controller.abort();

    const outcome = expectKind(await running, "cancelled");

    expect(h.scheduler.scheduledDelays).toEqual([RETRY_DELAY_MS]);
    expect(h.scheduler.cancelCalls()).toBe(1);
    expect(h.scheduler.pendingCount()).toBe(0);
    expect(h.turn.calls).toHaveLength(1);
    expect(outcome.openMessageId).toBe(INITIAL_MESSAGE_ID);
  });
});

describe("runAgent: provider failures and retries", () => {
  it("fails the run with the provider's error, keeping the streamed text", async () => {
    const h = createLoopHarness({
      turns: [failedTurn({ producedOutput: true, text: "half" })],
    });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome).toMatchObject({
      cause: "provider",
      text: "half",
      error: NOT_RETRYABLE,
      openMessageId: INITIAL_MESSAGE_ID,
    });
  });

  it("fails after tools ran, with the new placeholder still open", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")]), failedTurn()] });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome.openMessageId).toBe("msg_open_1");
    expect(h.executor.calls).toHaveLength(1);
    expectSettleable(h, outcome);
  });

  it("retries a retryable failure that produced no output, once, after the delay", async () => {
    const h = createLoopHarness({
      limits: { maxTransientRetries: 1 },
      turns: [
        { ...failedTurn({ retryable: true }), usage: { inputTokens: 5, outputTokens: 0 } },
        answerTurn("ok", { inputTokens: 7, outputTokens: 3 }),
      ],
    });
    const running = h.run();
    await vi.waitFor(() => {
      expect(h.scheduler.pendingCount()).toBe(1);
    });
    expect(h.turn.calls).toHaveLength(1);
    h.scheduler.fire();

    const outcome = expectKind(await running, "completed");

    expect(h.scheduler.scheduledDelays).toEqual([RETRY_DELAY_MS]);
    expect(h.turn.calls).toHaveLength(2);
    expect(h.turn.calls[1]?.messageId).toBe(h.turn.calls[0]?.messageId);
    expect(h.turn.calls[1]?.request).toEqual(h.turn.calls[0]?.request);
    expect(outcome.usage).toEqual({ inputTokens: 12, outputTokens: 3 });
  });

  it("does not retry after output reached the client", async () => {
    const h = createLoopHarness({
      turns: [failedTurn({ retryable: true, producedOutput: true }), answerTurn()],
    });
    expectKind(await h.run(), "failed");
    expect(h.turn.calls).toHaveLength(1);
    expect(h.scheduler.scheduledDelays).toEqual([]);
  });

  it("does not retry a failure the provider marks permanent", async () => {
    const h = createLoopHarness({ turns: [failedTurn(), answerTurn()] });
    expectKind(await h.run(), "failed");
    expect(h.turn.calls).toHaveLength(1);
  });

  it("gives up when the retries are used up", async () => {
    const h = createLoopHarness({
      limits: { maxTransientRetries: 1 },
      deps: { schedule: (callback) => (callback(), () => undefined) },
      turns: [failedTurn({ retryable: true }), failedTurn({ retryable: true }), answerTurn()],
    });
    expectKind(await h.run(), "failed");
    expect(h.turn.calls).toHaveLength(2);
  });

  it("does not retry at all when retries are set to zero", async () => {
    const h = createLoopHarness({
      limits: { maxTransientRetries: 0 },
      turns: [failedTurn({ retryable: true }), answerTurn()],
    });
    expectKind(await h.run(), "failed");
    expect(h.turn.calls).toHaveLength(1);
  });

  it("spends the retry budget once per run, not once per round", async () => {
    const h = createLoopHarness({
      limits: { maxTransientRetries: 1 },
      deps: { schedule: (callback) => (callback(), () => undefined) },
      turns: [
        failedTurn({ retryable: true }),
        toolCallsTurn([call("c1")]),
        failedTurn({ retryable: true }),
        answerTurn(),
      ],
    });
    expectKind(await h.run(), "failed");
    expect(h.turn.calls).toHaveLength(3);
  });

  it("never retries a tool execution", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), answerTurn()],
      executorSteps: [(c) => resultWithOutcome(c, { status: "failed", code: "tool_threw" })],
    });
    await h.run();
    expect(h.executor.calls).toHaveLength(1);
  });
});

describe("runAgent: the cause of a failed turn", () => {
  const INTERNAL = {
    code: "internal",
    message: "Something went wrong while answering.",
    retryable: false,
  } as const;

  it("is internal when the turn failed inside the application, as a refused bus event does", async () => {
    const h = createLoopHarness({
      turns: [
        { ...failedTurn({ producedOutput: true, text: "Par" }), error: INTERNAL },
        answerTurn(),
      ],
    });
    expect(expectKind(await h.run(), "failed")).toMatchObject({
      cause: "internal",
      text: "Par",
      error: { code: "internal" },
    });
  });

  it("is provider for a provider error, and keeps the usage of the failed attempt", async () => {
    const h = createLoopHarness({
      turns: [{ ...failedTurn(), usage: { inputTokens: 5, outputTokens: 1 } }, answerTurn()],
    });
    expect(expectKind(await h.run(), "failed")).toMatchObject({
      cause: "provider",
      usage: { inputTokens: 5, outputTokens: 1 },
    });
  });
});

describe("runAgent: a malformed model response", () => {
  it("fails on a call id repeated within one response, before storing anything", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("dup"), call("dup")], "words")],
    });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome).toMatchObject({
      cause: "provider",
      text: "words",
      openMessageId: INITIAL_MESSAGE_ID,
      error: { code: "malformed-response", retryable: false },
    });
    expect(h.transcript.entries).toEqual([]);
    expect(h.executor.calls).toHaveLength(0);
  });

  it("fails on a call id that an earlier round already used", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), toolCallsTurn([call("c1")]), answerTurn()],
    });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome.error.code).toBe("malformed-response");
    expect(h.executor.calls).toHaveLength(1);
    expect(outcome.openMessageId).toBe("msg_open_1");
    expectSettleable(h, outcome);
  });

  it("fails when calls come back although no tool was offered", async () => {
    const h = createLoopHarness({ toolIds: [], turns: [toolCallsTurn([call("c1")])] });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome.error.code).toBe("malformed-response");
    expect(h.executor.calls).toHaveLength(0);
    expect(h.transcript.entries).toEqual([]);
  });

  it("fails on a tool_calls turn with no calls", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([])] });
    expect(expectKind(await h.run(), "failed").error.code).toBe("malformed-response");
  });
});

describe("runAgent: internal faults", () => {
  it("fails with cause internal when the pipeline cannot record the call", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1"), call("c2")]), answerTurn()],
      executorSteps: [
        () => {
          throw new ToolPipelineError("intent_not_recorded");
        },
      ],
    });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome).toMatchObject({
      cause: "internal",
      error: { code: "internal", retryable: false },
    });
    expect(h.executor.calls).toHaveLength(1);
    expect(h.transcript.entries.filter((entry) => entry.kind === "result")).toHaveLength(0);
    expect(h.events.events.some((event) => event.type === "toolCompleted")).toBe(false);
    expectSettleable(h, outcome);
  });

  it("treats any other executor throw as internal and logs only the class", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")])],
      executorSteps: [
        () => {
          throw new Error(`boom ${SENTINEL}`);
        },
      ],
    });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome.cause).toBe("internal");
    expect(JSON.stringify(outcome)).not.toContain(SENTINEL);
    expect(JSON.stringify(h.logger.lines)).not.toContain(SENTINEL);
  });

  it.each(["round", "result", "open"] as const)(
    "turns a failing transcript write (%s) into an internal failure",
    async (kind) => {
      const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")]), answerTurn()] });
      h.transcript.failOn(kind);
      const outcome = expectKind(await h.run(), "failed");
      expect(outcome).toMatchObject({ cause: "internal", error: { code: "internal" } });
    },
  );

  it("keeps the model's text on an internal failure before the round was stored", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")], "words")] });
    h.transcript.failOn("round");
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome).toMatchObject({ text: "words", openMessageId: INITIAL_MESSAGE_ID });
  });

  it("turns a throwing run state port into an internal failure", async () => {
    const h = createLoopHarness({ turns: [toolCallsTurn([call("c1")])] });
    h.deps.runState.advance = () => {
      throw new Error("illegal");
    };
    expect(expectKind(await h.run(), "failed").cause).toBe("internal");
  });

  it("turns a throwing model turn into an internal failure", async () => {
    const h = createLoopHarness({
      turns: [
        () => {
          throw new Error(SENTINEL);
        },
      ],
    });
    const outcome = expectKind(await h.run(), "failed");
    expect(outcome.cause).toBe("internal");
    expect(JSON.stringify(h.logger.lines)).not.toContain(SENTINEL);
  });
});

describe("runAgent: usage and logging", () => {
  it("sums the usage of every round and reports null when none was reported", async () => {
    const h = createLoopHarness({
      turns: [
        toolCallsTurn([call("c1")], "", { inputTokens: 10, outputTokens: 1, costUsd: 0.1 }),
        answerTurn("x", { inputTokens: 20, outputTokens: 2, costUsd: 0.2 }),
      ],
    });
    const outcome = expectKind(await h.run(), "completed");
    expect(outcome.usage).toEqual({ inputTokens: 30, outputTokens: 3, costUsd: 0.1 + 0.2 });
    expect(h.transcript.entries[0]).toMatchObject({ meta: { usage: { inputTokens: 10 } } });

    const bare = createLoopHarness({ turns: [answerTurn()] });
    expect(expectKind(await bare.run(), "completed").usage).toBeNull();
  });

  it("keeps the usage already spent on a failed or cancelled run", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")], "", { inputTokens: 4, outputTokens: 1 }), failedTurn()],
    });
    expect(expectKind(await h.run(), "failed").usage).toEqual({ inputTokens: 4, outputTokens: 1 });
  });

  it("logs ids, counts and codes only", async () => {
    const h = createLoopHarness({
      limits: { maxToolRounds: 1 },
      turns: [
        toolCallsTurn([{ id: "c1", name: "test.echo", arguments: { text: SENTINEL } }], SENTINEL),
        toolCallsTurn([call("c2")], SENTINEL),
      ],
      executorSteps: [(c) => succeededResult(c, SENTINEL)],
    });
    await h.run();
    expect(h.logger.lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(h.logger.lines)).not.toContain(SENTINEL);
  });
});
