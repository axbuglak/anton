import type { ToolDefinition } from "../contracts/index.js";

/** Tool definitions shared by the scripted cases and the live checks, so both offer the same tools. */
export const SEARCH_TOOL: ToolDefinition = {
  name: "obsidian.search",
  description: "Search notes",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
};

export const CLOCK_TOOL: ToolDefinition = {
  name: "clock.now",
  description: "Current time",
  inputSchema: { type: "object", properties: {} },
};

/**
 * A trivial dotted tool for live runs. The dot makes the adapter's name encoding (`demo__echo` on
 * the wire) part of a real round trip.
 */
export const ECHO_TOOL: ToolDefinition = {
  name: "demo.echo",
  description: "Returns the given text unchanged",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
};
