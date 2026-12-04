import type { ModelFacingTool } from "@anton/tool-registry";
import { describe, expect, it, vi } from "vitest";
import type { ToolSelectionQuery, ToolSelector } from "../discovery/types.js";
import { rejectedResult, succeededResult } from "../testing/in-memory-ports.js";
import { answerTurn, call, createLoopHarness, toolCallsTurn } from "../testing/loop-harness.js";

const SENTINEL_USER_TEXT = "SENTINEL-user-text-about-the-dentist";

function offering(...ids: string[]): ModelFacingTool[] {
  return ids.map((name) => ({
    name,
    description: `SENTINEL-description of ${name}`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }));
}

function recordingSelector(pick: (round: number) => ModelFacingTool[]) {
  const queries: ToolSelectionQuery[] = [];
  const ended: string[] = [];
  const selector: ToolSelector = {
    select: (query) => {
      queries.push(query);
      return pick(queries.length);
    },
    endRun: (runId) => {
      ended.push(runId);
    },
  };
  return { selector, queries, ended };
}

describe("runAgent tool selection", () => {
  it("asks the selector every round with the run id, the user text and the permissions", async () => {
    const { selector, queries } = recordingSelector(() => offering("test.echo"));
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), answerTurn()],
      executorSteps: [(c) => succeededResult(c)],
      input: { userText: SENTINEL_USER_TEXT },
      deps: { toolSelector: selector },
    });

    await h.run();

    expect(queries.map((query) => query.runId)).toEqual(["run_test", "run_test"]);
    expect(queries[0]?.userText).toBe(SENTINEL_USER_TEXT);
    expect(queries[0]?.grantedPermissions).toBe(h.deps.grantedPermissions);
  });

  it("offers a different set in round 2 when the selector changes its mind", async () => {
    const { selector } = recordingSelector((round) =>
      round === 1 ? offering("test.echo") : offering("test.echo", "test.found"),
    );
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), answerTurn()],
      executorSteps: [(c) => succeededResult(c)],
      deps: { toolSelector: selector },
    });

    await h.run();

    const names = (index: number) => h.turn.calls[index]?.request.tools?.map((tool) => tool.name);
    expect(names(0)).toEqual(["test.echo"]);
    expect(names(1)).toEqual(["test.echo", "test.found"]);
  });

  it("scopes the executor to the selected set: a known but unselected tool is not offered", async () => {
    const { selector } = recordingSelector(() => offering("test.echo"));
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1", "test.hidden")]), answerTurn()],
      toolIds: ["test.echo"],
      unofferedToolIds: ["test.hidden"],
      executorSteps: [(c) => rejectedResult(c, "permission_denied")],
      deps: { toolSelector: selector },
    });

    await h.run();

    expect(h.executor.calls[0]?.scope.offeredToolIds).toEqual(new Set(["test.echo"]));
    expect(h.events.events[0]).toMatchObject({ type: "toolRequested", toolId: null });
  });

  it("sends no `tools` key when the selector offers nothing", async () => {
    const { selector } = recordingSelector(() => []);
    const h = createLoopHarness({ turns: [answerTurn()], deps: { toolSelector: selector } });

    await h.run();

    const request = h.turn.calls[0]?.request;
    expect(request !== undefined && "tools" in request).toBe(false);
  });

  it("falls back to the catalog when no selector is injected", async () => {
    const h = createLoopHarness({ turns: [answerTurn()], toolIds: ["test.echo"] });

    await h.run();

    expect(h.turn.calls[0]?.request.tools?.map((tool) => tool.name)).toEqual(["test.echo"]);
  });
});

describe("runAgent endRun", () => {
  it("ends the run once on a completed outcome", async () => {
    const { selector, ended } = recordingSelector(() => []);
    const h = createLoopHarness({ turns: [answerTurn()], deps: { toolSelector: selector } });

    expect((await h.run()).kind).toBe("completed");

    expect(ended).toEqual(["run_test"]);
  });

  it("ends the run on a failed outcome", async () => {
    const { selector, ended } = recordingSelector(() => []);
    const failed = {
      kind: "failed" as const,
      text: "",
      error: { code: "unavailable", message: "x", retryable: false } as const,
      producedOutput: false,
      usage: null,
    };
    const h = createLoopHarness({ turns: [failed], deps: { toolSelector: selector } });

    expect((await h.run()).kind).toBe("failed");

    expect(ended).toEqual(["run_test"]);
  });

  it("ends the run on a cancelled outcome", async () => {
    const { selector, ended } = recordingSelector(() => []);
    const controller = new AbortController();
    controller.abort();
    const h = createLoopHarness({
      turns: [answerTurn()],
      signal: controller.signal,
      deps: { toolSelector: selector },
    });

    expect((await h.run()).kind).toBe("cancelled");

    expect(ended).toEqual(["run_test"]);
  });

  it("ends the run when the selector itself throws, and reports an internal failure", async () => {
    const ended: string[] = [];
    const selector: ToolSelector = {
      select: () => {
        throw new Error("boom");
      },
      endRun: (runId) => {
        ended.push(runId);
      },
    };
    const h = createLoopHarness({ turns: [answerTurn()], deps: { toolSelector: selector } });

    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "failed", cause: "internal" });
    expect(ended).toEqual(["run_test"]);
  });
});

describe("runAgent selection logging", () => {
  it("logs the offered ids per round and nothing else about the tools or the user text", async () => {
    const { selector } = recordingSelector(() => offering("test.echo", "test.found"));
    const h = createLoopHarness({
      turns: [answerTurn()],
      input: { userText: SENTINEL_USER_TEXT },
      deps: { toolSelector: selector },
    });

    await h.run();

    const line = h.logger.lines.find((entry) => entry.fields["offeredCount"] !== undefined);
    expect(line).toMatchObject({
      level: "debug",
      fields: {
        runId: "run_test",
        round: 1,
        offeredCount: 2,
        offeredToolIds: ["test.echo", "test.found"],
      },
    });
    const everything = JSON.stringify(h.logger.lines);
    expect(everything).not.toContain(SENTINEL_USER_TEXT);
    expect(everything).not.toContain("SENTINEL-description");
  });

  it("logs nothing about tools when none are offered", async () => {
    const h = createLoopHarness({ turns: [answerTurn()], toolIds: [] });
    const spy = vi.spyOn(h.logger, "debug");

    await h.run();

    expect(spy).not.toHaveBeenCalled();
  });
});
