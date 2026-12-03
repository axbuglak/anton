import { describe, expect, it } from "vitest";
import {
  createExecutorHarness,
  defineEchoTool,
} from "../tool-execution/testing/executor-harness.js";
import { answerTurn, createLoopHarness, toolCallsTurn } from "../testing/loop-harness.js";
import type { LoopHarness } from "../testing/loop-harness.js";

// The loop against the real registry, pipeline and policy gate: the model's calls are scripted,
// everything after them is the production code path.

function withRealPipeline(turns: Parameters<typeof createLoopHarness>[0]["turns"]): {
  loop: LoopHarness;
  rows: ReturnType<typeof createExecutorHarness>["repository"]["rows"];
} {
  const pipeline = createExecutorHarness({ tools: [defineEchoTool()] });
  const loop = createLoopHarness({
    turns,
    deps: { catalog: pipeline.registry, executor: pipeline.executor },
  });
  return { loop, rows: pipeline.repository.rows };
}

const echo = (id: string, args: Record<string, unknown>) => ({
  id,
  name: "test.echo",
  arguments: args as never,
});

describe("runAgent with the real tool pipeline", () => {
  it("runs a registered tool and feeds its framed result back to the model", async () => {
    const { loop, rows } = withRealPipeline([
      toolCallsTurn([echo("c1", { text: "hi" })]),
      answerTurn("done"),
    ]);

    const outcome = await loop.run();

    expect(outcome.kind).toBe("completed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "succeeded", idempotencyKey: "run_test:1" });
    const toolMessage = loop.turn.calls[1]?.request.messages.at(-1);
    expect(toolMessage).toMatchObject({ role: "tool", toolCallId: "c1", isError: false });
    expect(toolMessage?.role === "tool" && toolMessage.content).toContain("<anton:tool-result");
    expect(loop.events.events.at(-1)).toMatchObject({
      type: "toolCompleted",
      outcome: { status: "succeeded" },
    });
  });

  it("reports invalid arguments to the model and accepts the corrected call", async () => {
    const { loop, rows } = withRealPipeline([
      toolCallsTurn([echo("c1", { text: 42 })]),
      toolCallsTurn([echo("c2", { text: "fixed" })]),
      answerTurn("done"),
    ]);

    expect((await loop.run()).kind).toBe("completed");

    expect(rows.map((row) => row.status)).toEqual(["rejected", "succeeded"]);
    expect(rows.map((row) => row.idempotencyKey)).toEqual(["run_test:1", "run_test:2"]);
    const toolMessages = loop.turn.calls[2]?.request.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toMatchObject([{ isError: true }, { isError: false }]);
  });

  it("rejects a tool the model made up, without running anything", async () => {
    const { loop, rows } = withRealPipeline([
      toolCallsTurn([{ id: "c1", name: "shell.exec", arguments: { cmd: "id" } }]),
      answerTurn("done"),
    ]);

    expect((await loop.run()).kind).toBe("completed");

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "rejected", rejectionReason: "unknown_tool" });
    expect(loop.events.events[0]).toMatchObject({ type: "toolRequested", toolId: null });
  });
});
