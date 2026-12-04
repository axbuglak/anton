import { SEARCH_TOOLS_ID } from "@anton/agent-runtime";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TOOL_DISCOVERY_CAP_MESSAGE,
  TOOL_DISCOVERY_DUPLICATE_MESSAGE,
  createToolDiscovery,
} from "./tool-discovery.js";

const NO_PERMISSIONS = new Set<never>();

function echoTool(id: string) {
  return defineTool({
    id,
    description: `Echo tool ${id}.`,
    input: z.strictObject({ text: z.string() }),
    timeoutMs: 1_000,
    permissions: [],
    risk: "low",
    execute: (input) => Promise.resolve({ echoed: input.text }),
  });
}

function setup(toolIds: readonly string[], maxOffered: number, essentialToolIds?: string[]) {
  const registry = createToolRegistry();
  for (const id of toolIds) registry.register(echoTool(id));
  const selector = createToolDiscovery({
    registry,
    maxOffered,
    grantedPermissions: NO_PERMISSIONS,
    ...(essentialToolIds === undefined ? {} : { essentialToolIds }),
  });
  const offered = () =>
    selector
      .select({ runId: "run_1", userText: "hello", grantedPermissions: NO_PERMISSIONS })
      .map((tool) => tool.name);
  return { registry, selector, offered };
}

describe("createToolDiscovery", () => {
  it("registers no search_tools and offers nothing for an empty registry", () => {
    const { registry, offered } = setup([], 12);

    expect(registry.get(SEARCH_TOOLS_ID)).toBeUndefined();
    expect(offered()).toEqual([]);
  });

  it("registers search_tools once another tool exists", () => {
    const { registry } = setup(["test.echo"], 12);

    expect(registry.get(SEARCH_TOOLS_ID)).toMatchObject({ enabled: true, risk: "low" });
  });

  it("offers every tool and hides search_tools when all of them fit", () => {
    const { offered } = setup(["a.one", "b.two"], 12);

    expect(offered()).toEqual(["a.one", "b.two"]);
  });

  it("offers search_tools within the cap when not everything fits", () => {
    const { offered } = setup(["a.one", "b.two", "c.three", "d.four"], 2);

    const names = offered();
    expect(names.length).toBeLessThanOrEqual(2);
    expect(names).toContain(SEARCH_TOOLS_ID);
  });

  it("throws when search_tools is already registered, so one store is never split in two", () => {
    const { registry } = setup(["test.echo"], 12);

    expect(() =>
      createToolDiscovery({ registry, maxOffered: 12, grantedPermissions: NO_PERMISSIONS }),
    ).toThrow(TOOL_DISCOVERY_DUPLICATE_MESSAGE);
  });

  it("throws for a foreign search_tools registered before discovery", () => {
    const registry = createToolRegistry();
    registry.register(echoTool(SEARCH_TOOLS_ID));

    expect(() =>
      createToolDiscovery({ registry, maxOffered: 12, grantedPermissions: NO_PERMISSIONS }),
    ).toThrow(TOOL_DISCOVERY_DUPLICATE_MESSAGE);
  });

  it("does not cover tools registered after it ran: register every tool first", () => {
    const { registry, offered } = setup([], 12);
    registry.register(echoTool("late.tool"));

    expect(registry.get(SEARCH_TOOLS_ID)).toBeUndefined();
    expect(offered()).toEqual(["late.tool"]);
  });

  it("refuses a cap that cannot hold the essential tools and search_tools", () => {
    expect(() => setup(["test.echo"], 2, ["a", "b"])).toThrow(TOOL_DISCOVERY_CAP_MESSAGE);
    expect(() => setup(["test.echo"], 1, ["a"])).toThrow(TOOL_DISCOVERY_CAP_MESSAGE);
  });

  it("accepts essentials plus one exactly at the cap", () => {
    expect(() => setup(["test.echo"], 3, ["a", "b"])).not.toThrow();
    expect(() => setup(["test.echo"], 1)).not.toThrow();
  });
});
