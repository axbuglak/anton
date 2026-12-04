import type { Permission } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { createExecutorHarness, callOf } from "../tool-execution/testing/executor-harness.js";
import { createDiscoveryStore } from "./discovery-store.js";
import {
  MAX_SEARCH_RESULTS,
  SEARCH_RESULT_DESCRIPTION_CHARS,
  createSearchToolsTool,
} from "./search-tools-tool.js";
import { SEARCH_TOOLS_ID } from "./types.js";
import type { ToolDiscoveryConfig } from "./types.js";
import { NOTES_TOOLS, configOf, fixtureTool, registryOf } from "./testing/fixtures.js";
import type { DefinedTool } from "@anton/tool-registry";

const CONTEXT = {
  runId: "run_1",
  conversationId: "conv_1",
  signal: new AbortController().signal,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  clock: { now: () => new Date(0) },
};

interface Found {
  tools: { id: string; description: string }[];
}

async function runSearch(
  tool: DefinedTool,
  raw: unknown,
): Promise<{ ok: true; found: Found } | { ok: false }> {
  const parsed = tool.implementation.parseInput(raw);
  if (!parsed.ok) return { ok: false };
  const found = (await tool.implementation.execute(parsed.value, CONTEXT)) as unknown as Found;
  return { ok: true, found };
}

function setup(
  tools: readonly DefinedTool[],
  options: {
    config?: Partial<ToolDiscoveryConfig>;
    granted?: ReadonlySet<Permission>;
  } = {},
) {
  const registry = registryOf(tools);
  const store = createDiscoveryStore();
  const config = configOf(options.config);
  const tool = createSearchToolsTool({
    catalog: registry,
    store,
    config,
    grantedPermissions: options.granted ?? new Set(),
  });
  return { registry, store, tool };
}

describe("search_tools metadata", () => {
  it("is a low-risk, permissionless tool with a strict input schema", () => {
    const { tool } = setup(NOTES_TOOLS);
    expect(tool.metadata).toMatchObject({
      id: "search_tools",
      risk: "low",
      permissions: [],
      timeoutMs: 2000,
      enabled: true,
    });
    expect(tool.metadata.inputSchema).toMatchObject({ additionalProperties: false });
  });
});

describe("search_tools input", () => {
  const { tool } = setup(NOTES_TOOLS);

  it.each([
    ["extra key", { query: "notes", extra: 1 }],
    ["empty query", { query: "" }],
    ["too long", { query: "x".repeat(201) }],
    ["wrong type", { query: 5 }],
    ["missing", {}],
    ["not an object", "notes"],
    ["array", []],
  ])("rejects %s", async (_label, raw) => {
    expect(await runSearch(tool, raw)).toEqual({ ok: false });
  });

  it("accepts a 200 character query", async () => {
    expect((await runSearch(tool, { query: "x".repeat(200) })).ok).toBe(true);
  });

  it("refuses to execute input that did not come from its own parseInput", async () => {
    await expect(
      tool.implementation.execute({ query: "notes" } as never, CONTEXT),
    ).rejects.toThrow();
  });
});

describe("search_tools results", () => {
  it("returns ids and descriptions of matching tools and records them", async () => {
    const { tool, store } = setup([...NOTES_TOOLS, fixtureTool({ id: SEARCH_TOOLS_ID })]);
    const result = await runSearch(tool, { query: "search my notes" });
    expect(result).toEqual({
      ok: true,
      found: {
        tools: [
          { id: "obsidian.search", description: "Search the notes vault." },
          { id: "obsidian.read", description: "Read one note." },
        ],
      },
    });
    expect(store.discovered("run_1")).toEqual(["obsidian.search", "obsidian.read"]);
  });

  it("works for a German query", async () => {
    const { tool } = setup(NOTES_TOOLS);
    const result = await runSearch(tool, { query: "Notizen" });
    expect(result.ok && result.found.tools.map((found) => found.id)).toEqual(
      expect.arrayContaining(["obsidian.search", "obsidian.read"]),
    );
  });

  it("excludes itself and the essential tools", async () => {
    const { tool } = setup(
      [...NOTES_TOOLS, fixtureTool({ id: SEARCH_TOOLS_ID, keywords: ["notes"] })],
      { config: { essentialToolIds: ["obsidian.read"] } },
    );
    const result = await runSearch(tool, { query: "notes" });
    expect(result.ok && result.found.tools.map((found) => found.id)).toEqual(["obsidian.search"]);
  });

  it("never returns a disabled, ungranted or unhealthy tool", async () => {
    const { tool, store } = setup(
      [
        fixtureTool({ id: "off", keywords: ["alpha"], enabled: false }),
        fixtureTool({ id: "locked", keywords: ["alpha"], permissions: ["files.read"] }),
        fixtureTool({ id: "sick", keywords: ["alpha"] }),
        fixtureTool({ id: "fine", keywords: ["alpha"] }),
      ],
      { config: { isHealthy: (metadata) => metadata.id !== "sick" } },
    );
    const result = await runSearch(tool, { query: "alpha" });
    expect(result.ok && result.found.tools.map((found) => found.id)).toEqual(["fine"]);
    expect(store.discovered("run_1")).toEqual(["fine"]);
  });

  it("returns a granted permissioned tool", async () => {
    const { tool } = setup(
      [fixtureTool({ id: "locked", keywords: ["alpha"], permissions: ["files.read"] })],
      { granted: new Set<Permission>(["files.read"]) },
    );
    const result = await runSearch(tool, { query: "alpha" });
    expect(result.ok && result.found.tools).toHaveLength(1);
  });

  it("limits the number of results and the description length", async () => {
    const long = "é😀".repeat(300);
    const tools = Array.from({ length: 9 }, (_, index) =>
      fixtureTool({ id: `many_${String(index)}`, keywords: ["alpha"], description: long }),
    );
    const { tool } = setup(tools);
    const result = await runSearch(tool, { query: "alpha" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.found.tools).toHaveLength(MAX_SEARCH_RESULTS);
    const [first] = result.found.tools;
    expect(Array.from(first?.description ?? "")).toHaveLength(SEARCH_RESULT_DESCRIPTION_CHARS);
    expect(first?.description).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("returns nothing and records nothing for a query without usable terms", async () => {
    const { tool, store } = setup(NOTES_TOOLS);
    const result = await runSearch(tool, { query: "the and of" });
    expect(result).toEqual({ ok: true, found: { tools: [] } });
    expect(store.discovered("run_1")).toEqual([]);
  });
});

describe("search_tools under a small cap", () => {
  const alphaTools = ["a1", "a2", "a3"].map((id) => fixtureTool({ id, keywords: ["alpha"] }));

  async function foundIds(config: Partial<ToolDiscoveryConfig>): Promise<string[]> {
    const { tool, store } = setup(alphaTools, { config });
    const result = await runSearch(tool, { query: "alpha" });
    expect(result.ok).toBe(true);
    const ids = result.ok ? result.found.tools.map((found) => found.id) : [];
    expect(store.discovered("run_1")).toEqual(ids);
    return ids;
  }

  it("returns nothing when the cap holds only search_tools", async () => {
    expect(await foundIds({ maxOffered: 1 })).toEqual([]);
  });

  it("returns one tool when exactly one slot is free", async () => {
    expect(await foundIds({ maxOffered: 2 })).toEqual(["a1"]);
  });

  it("returns nothing when the essential tools fill the cap", async () => {
    expect(await foundIds({ maxOffered: 3, essentialToolIds: ["e1", "e2"] })).toEqual([]);
  });

  it("returns as many tools as there are free slots", async () => {
    expect(await foundIds({ maxOffered: 3, essentialToolIds: ["e1"] })).toEqual(["a1"]);
    expect(await foundIds({ maxOffered: 3 })).toEqual(["a1", "a2"]);
  });
});

describe("search_tools through the real executor", () => {
  it("runs with the default policy gate and records the discovery", async () => {
    const registry = registryOf([...NOTES_TOOLS]);
    const store = createDiscoveryStore();
    const tool = createSearchToolsTool({
      catalog: registry,
      store,
      config: configOf(),
      grantedPermissions: new Set(),
    });
    const harness = createExecutorHarness({ tools: [...NOTES_TOOLS, tool] });

    const result = await harness.executor.execute(
      callOf(SEARCH_TOOLS_ID, { query: "notes" }),
      harness.scope(),
    );

    expect(result.outcome).toMatchObject({ status: "succeeded" });
    expect(result.message.content).toContain("obsidian.search");
    expect(store.discovered("run_test")).toEqual(["obsidian.search", "obsidian.read"]);
  });
});
