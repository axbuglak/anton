import { describe, expect, it } from "vitest";
import {
  SEARCH_TOOLS_ID,
  createDiscoveryStore,
  createSearchToolsTool,
  createToolSelector,
} from "../discovery/index.js";
import type { ToolDiscoveryConfig } from "../discovery/index.js";
import { answerTurn, createLoopHarness, toolCallsTurn } from "../testing/loop-harness.js";
import {
  createExecutorHarness,
  defineEchoTool,
} from "../tool-execution/testing/executor-harness.js";

// The loop with the real selector, the real `search_tools` tool, the real registry and executor.
// Only the model is scripted: round 1 asks for `search_tools`, round 2 must offer what it found.

const CALENDAR_TOOL = "calendar.lookup";
const NO_PERMISSIONS = new Set<never>();

function setup(maxOffered: number) {
  const config: ToolDiscoveryConfig = {
    maxOffered,
    essentialToolIds: [],
    searchToolId: SEARCH_TOOLS_ID,
  };
  const store = createDiscoveryStore();
  const pipeline = createExecutorHarness({
    tools: [
      defineEchoTool({ id: "test.echo" }),
      defineEchoTool({ id: CALENDAR_TOOL }),
      defineEchoTool({ id: "notes.read" }),
      defineEchoTool({ id: "web.fetch" }),
    ],
  });
  pipeline.registry.register(
    createSearchToolsTool({
      catalog: pipeline.registry,
      store,
      config,
      grantedPermissions: NO_PERMISSIONS,
    }),
  );
  const toolSelector = createToolSelector({ catalog: pipeline.registry, store, config });
  return { pipeline, store, toolSelector };
}

const searchCall = (query: string) => ({
  id: "c1",
  name: SEARCH_TOOLS_ID,
  arguments: { query },
});

describe("runAgent with real tool discovery", () => {
  it("offers a tool found by search_tools in the next round", async () => {
    const { pipeline, toolSelector } = setup(2);
    const h = createLoopHarness({
      turns: [toolCallsTurn([searchCall("calendar lookup")]), answerTurn("done")],
      input: { userText: "hello" },
      deps: { catalog: pipeline.registry, executor: pipeline.executor, toolSelector },
    });

    const outcome = await h.run();

    expect(outcome.kind).toBe("completed");
    const names = (index: number) => h.turn.calls[index]?.request.tools?.map((tool) => tool.name);
    expect(names(0)).toContain(SEARCH_TOOLS_ID);
    expect(names(0)).not.toContain(CALENDAR_TOOL);
    expect(names(0)).toEqual([SEARCH_TOOLS_ID]);
    expect(names(1)).toContain(CALENDAR_TOOL);
    expect(names(1)).toContain(SEARCH_TOOLS_ID);
    expect(names(1)).toHaveLength(2);
  });

  it("rejects a call to a registered tool that was never offered or discovered", async () => {
    const { pipeline, toolSelector } = setup(2);
    const h = createLoopHarness({
      turns: [
        toolCallsTurn([{ id: "c1", name: "web.fetch", arguments: { text: "x" } }]),
        answerTurn(),
      ],
      deps: { catalog: pipeline.registry, executor: pipeline.executor, toolSelector },
    });

    await h.run();

    expect(pipeline.repository.rows.map((row) => row.status)).toEqual(["rejected"]);
    expect(h.events.events[0]).toMatchObject({ type: "toolRequested", toolId: null });
  });

  it("forgets the discoveries when the run ends", async () => {
    const { pipeline, store, toolSelector } = setup(2);
    const h = createLoopHarness({
      turns: [toolCallsTurn([searchCall("calendar lookup")]), answerTurn("done")],
      deps: { catalog: pipeline.registry, executor: pipeline.executor, toolSelector },
    });

    await h.run();

    expect(store.discovered("run_test")).toEqual([]);
  });

  it("offers every tool, and no search_tools, when all of them fit", async () => {
    const { pipeline, toolSelector } = setup(12);
    const h = createLoopHarness({
      turns: [answerTurn()],
      deps: { catalog: pipeline.registry, executor: pipeline.executor, toolSelector },
    });

    await h.run();

    const names = h.turn.calls[0]?.request.tools?.map((tool) => tool.name);
    expect(names).toEqual(["calendar.lookup", "notes.read", "test.echo", "web.fetch"]);
  });
});
