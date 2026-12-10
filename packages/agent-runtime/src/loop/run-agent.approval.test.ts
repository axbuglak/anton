import { describe, expect, it } from "vitest";
import {
  answerTurn,
  call,
  createLoopHarness,
  toolCallsTurn,
  transitionTargets,
} from "../testing/loop-harness.js";
import { succeededResult } from "../testing/in-memory-ports.js";
import type { ToolExecutorStep } from "../testing/in-memory-ports.js";
import type { ToolAwaitingApproval } from "../tool-execution/contracts.js";
import type { ResumeState } from "./types.js";

// The loop around a pause (P5-03, ADR-0039). The executor is scripted: it answers the first call
// with "awaiting approval", like the real pipeline does for a call that needs a decision.

const PAUSED: ToolAwaitingApproval = {
  callOrdinal: 1,
  awaitingApproval: {
    approvalId: "apr_000001",
    toolId: "test.echo",
    risk: "medium",
    summary: "Echo (test.echo, medium risk)",
    expiresAt: "2026-12-03T10:10:00.000Z",
  },
};

// A step is typed for a full result, so the pause is passed through a cast at this one seam.
const pauseStep = (() => Promise.resolve(PAUSED)) as unknown as ToolExecutorStep;

describe("pausing", () => {
  it("ends the loop with awaiting_approval, persists the state first and publishes the event", async () => {
    const harness = createLoopHarness({
      turns: [toolCallsTurn([call("call_1")])],
      executorSteps: [pauseStep],
    });

    const outcome = await harness.run();

    expect(outcome).toEqual({ kind: "awaiting_approval", approvalId: "apr_000001" });
    expect(transitionTargets(harness).at(-1)).toBe("awaiting_approval");
    expect(harness.runState.transitions.at(-1)?.reason).toBe("approval_required");
    const stateIndex = harness.journal.indexOf("state awaiting_approval");
    const eventIndex = harness.journal.indexOf("event.approvalRequired 1");
    expect(stateIndex).toBeGreaterThan(-1);
    expect(eventIndex).toBeGreaterThan(stateIndex);
    expect(harness.events.events.at(-1)).toMatchObject({
      type: "approvalRequired",
      approvalId: "apr_000001",
      callOrdinal: 1,
      toolId: "test.echo",
      risk: "medium",
    });
  });

  it("stores no tool result for the paused call and calls the model no further", async () => {
    const harness = createLoopHarness({
      turns: [toolCallsTurn([call("call_1")])],
      executorSteps: [pauseStep],
    });

    await harness.run();

    expect(harness.turn.calls).toHaveLength(1);
    expect(harness.transcript.entries.filter((entry) => entry.kind === "result")).toEqual([]);
  });

  it("does not execute the calls that follow the paused one in the same round", async () => {
    const harness = createLoopHarness({
      turns: [toolCallsTurn([call("call_1"), call("call_2")])],
      executorSteps: [pauseStep],
    });

    await harness.run();

    expect(harness.executor.calls.map((entry) => entry.call.id)).toEqual(["call_1"]);
  });
});

describe("resuming through the same entry point", () => {
  const resume = (overrides: Partial<ResumeState> = {}): ResumeState => ({
    roundMessageId: "msg_round",
    pendingCalls: [call("call_1"), call("call_2")],
    roundsDone: 0,
    executionsRecorded: 0,
    usage: null,
    ...overrides,
  });

  function resumed(steps: readonly ToolExecutorStep[], state: ResumeState = resume()) {
    return createLoopHarness({
      initialRunStatus: "tool_running",
      turns: [answerTurn("All done.")],
      executorSteps: steps,
      input: {
        resume: state,
        initialMessageId: "msg_round",
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [], toolCalls: [call("call_1"), call("call_2")] },
        ],
      },
    });
  }

  it("runs the pending calls in order, marks only the first as resumed, then asks the model", async () => {
    const harness = resumed([]);

    const outcome = await harness.run();

    expect(outcome).toMatchObject({ kind: "completed", text: "All done." });
    const scopes = harness.executor.calls.map((entry) => entry.scope);
    expect(scopes.map((scope) => scope.callOrdinal)).toEqual([1, 2]);
    expect(scopes.map((scope) => scope.resumedFromApproval === true)).toEqual([true, false]);
    expect(harness.turn.calls).toHaveLength(1);
  });

  it("does not announce the paused call twice", async () => {
    const harness = resumed([]);

    await harness.run();

    const announced = harness.events.events
      .filter((event) => event.type === "toolRequested")
      .map((event) => ("callOrdinal" in event ? event.callOrdinal : 0));
    // Call 1 was announced before the pause; only call 2 is announced now.
    expect(announced).toEqual([2]);
    const completed = harness.events.events.filter((event) => event.type === "toolCompleted");
    expect(completed).toHaveLength(2);
  });

  it("continues the call ordinals and limits from the persisted state", async () => {
    const harness = resumed([], resume({ executionsRecorded: 4, roundsDone: 2 }));

    await harness.run();

    expect(harness.executor.calls.map((entry) => entry.scope.callOrdinal)).toEqual([5, 6]);
  });

  it("can pause again on a later call of the same round", async () => {
    const harness = resumed([() => Promise.resolve(succeededResult(call("call_1"))), pauseStep]);

    const outcome = await harness.run();

    expect(outcome.kind).toBe("awaiting_approval");
    expect(harness.turn.calls).toHaveLength(0);
  });

  it("applies the tool-execution limit after resume: recorded executions count", async () => {
    // Two executions are recorded and the limit is 3. The resumed round admits one more (its
    // call was admitted before the pause); the next round asks for two more and is refused.
    const harness = createLoopHarness({
      initialRunStatus: "tool_running",
      turns: [toolCallsTurn([call("call_3"), call("call_4")], "more please")],
      limits: { maxToolExecutions: 3 },
      input: {
        resume: {
          roundMessageId: "msg_round",
          pendingCalls: [call("call_1")],
          roundsDone: 0,
          executionsRecorded: 2,
          usage: null,
        },
        initialMessageId: "msg_round",
      },
    });

    const outcome = await harness.run();

    expect(harness.executor.calls.map((entry) => entry.call.id)).toEqual(["call_1"]);
    expect(outcome).toMatchObject({ kind: "completed", limit: "max_tool_executions" });
  });

  it("offers only the paused call's own tool plus what the selector offers, never the siblings' tools", async () => {
    const harness = createLoopHarness({
      initialRunStatus: "tool_running",
      toolIds: ["test.echo"],
      unofferedToolIds: ["test.hidden"],
      turns: [answerTurn("done")],
      input: {
        resume: {
          roundMessageId: "msg_round",
          pendingCalls: [call("call_1", "test.echo"), call("call_2", "test.hidden")],
          roundsDone: 0,
          executionsRecorded: 0,
          usage: null,
        },
        initialMessageId: "msg_round",
      },
    });

    await harness.run();

    const offered = harness.executor.calls.map((entry) => [...entry.scope.offeredToolIds]);
    // The hidden tool is registered but was not offered: a sibling call to it stays unknown_tool.
    expect(offered[1]).not.toContain("test.hidden");
    expect(offered[0]).toContain("test.echo");
  });
});
