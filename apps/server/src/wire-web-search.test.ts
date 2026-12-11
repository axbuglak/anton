import { createToolRegistry } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config/load-config.js";
import { WEB_SEARCH_TOOL_ID } from "./tools/web-search.js";
import { wireWebSearchIntegration } from "./wire-web-search.js";

const CLOCK = { now: () => new Date("2026-12-11T10:00:00.000Z") };
const logger = { info: () => undefined };
const KEY = "BSA-test-key-0123456789";

function toolIds(registry: ReturnType<typeof createToolRegistry>): string[] {
  return registry.list().map((tool) => tool.id);
}

describe("wireWebSearchIntegration", () => {
  it("registers nothing and grants nothing without a key", () => {
    const registry = createToolRegistry();
    const granted = wireWebSearchIntegration(registry, loadConfig({}), logger, CLOCK).granted;
    expect(granted.size).toBe(0);
    expect(toolIds(registry)).not.toContain(WEB_SEARCH_TOOL_ID);
  });

  it("treats a blank key as not configured", () => {
    const registry = createToolRegistry();
    wireWebSearchIntegration(registry, loadConfig({ BRAVE_SEARCH_API_KEY: "   " }), logger, CLOCK);
    expect(toolIds(registry)).toHaveLength(0);
  });

  it("registers web.search and grants browser.read with a key", () => {
    const registry = createToolRegistry();
    const granted = wireWebSearchIntegration(
      registry,
      loadConfig({ BRAVE_SEARCH_API_KEY: KEY }),
      logger,
      CLOCK,
    ).granted;
    expect([...granted]).toEqual(["browser.read"]);
    expect(toolIds(registry)).toContain(WEB_SEARCH_TOOL_ID);
  });

  it("does not echo a malformed key in the config error", () => {
    let message = "";
    try {
      loadConfig({ BRAVE_SEARCH_API_KEY: "bad key with spaces" });
    } catch (error) {
      message = JSON.stringify(error) + String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("bad key");
  });
});
