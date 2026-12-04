import { describe, expect, it } from "vitest";
import { createDiscoveryStore } from "./discovery-store.js";
import { createToolSelector } from "./tool-selector.js";
import { SEARCH_TOOLS_ID } from "./types.js";
import { configOf, fixtureTool, registryOf } from "./testing/fixtures.js";

describe("createToolSelector", () => {
  const registry = registryOf([
    fixtureTool({ id: "tool_a" }),
    fixtureTool({ id: "tool_b" }),
    fixtureTool({ id: "tool_c" }),
    fixtureTool({ id: SEARCH_TOOLS_ID }),
  ]);
  const config = configOf({ maxOffered: 2 });
  const query = (runId: string) => ({
    runId,
    userText: "tool",
    grantedPermissions: new Set<never>(),
  });

  it("offers tools this run has discovered and forgets them at endRun", () => {
    const store = createDiscoveryStore();
    const selector = createToolSelector({ catalog: registry, store, config });
    store.record("run_1", ["tool_c"]);

    expect(selector.select(query("run_1")).map((tool) => tool.name)).toEqual([
      "search_tools",
      "tool_c",
    ]);
    selector.endRun("run_1");
    expect(store.discovered("run_1")).toEqual([]);
    expect(selector.select(query("run_1")).map((tool) => tool.name)).toEqual([
      "search_tools",
      "tool_a",
    ]);
  });

  it("is safe to end an unknown run", () => {
    const selector = createToolSelector({
      catalog: registry,
      store: createDiscoveryStore(),
      config,
    });
    expect(() => {
      selector.endRun("run_none");
    }).not.toThrow();
  });
});
