import type { JsonObject, JsonValue } from "@anton/domain";
import type { DefinedTool, ToolInputResult, ValidatedInput } from "../tool-implementation.js";
import { validateToolMetadata } from "../tool-metadata.js";

const EMPTY_OBJECT_SCHEMA: JsonObject = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const TEXT_OBJECT_SCHEMA: JsonObject = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
};

// Test-only mint: real tools get their ValidatedInput from defineTool.
function acceptObject(raw: unknown): ToolInputResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, issues: [{ path: "", message: "Expected an object." }] };
  }
  return { ok: true, value: raw as ValidatedInput };
}

interface FakeToolSpec {
  readonly id: string;
  readonly description: string;
  readonly inputSchema?: JsonObject;
  readonly risk?: "low" | "medium" | "high";
  readonly permissions?: readonly ("memory.read" | "memory.write" | "files.read" | "files.write")[];
  readonly category?: string;
  readonly keywords?: readonly string[];
  readonly enabled?: boolean;
  readonly result?: JsonValue;
}

/** Builds a tool through validateToolMetadata directly, bypassing defineTool. */
export function buildFakeTool(spec: FakeToolSpec): DefinedTool {
  const metadata = validateToolMetadata({
    id: spec.id,
    description: spec.description,
    inputSchema: spec.inputSchema ?? EMPTY_OBJECT_SCHEMA,
    risk: spec.risk ?? "low",
    permissions: spec.permissions ?? [],
    timeoutMs: 1000,
    enabled: spec.enabled ?? true,
    source: "native",
    ...(spec.category === undefined ? {} : { category: spec.category }),
    ...(spec.keywords === undefined ? {} : { keywords: spec.keywords }),
  });
  const result = spec.result ?? { ok: true };
  return {
    metadata,
    implementation: {
      parseInput: acceptObject,
      execute: () => Promise.resolve(result),
    },
  };
}

export const FAKE_TIME_TOOL = buildFakeTool({
  id: "system.get_time",
  description: "Current date and time, optionally in a timezone.",
  category: "system",
  keywords: ["clock", "date", "time"],
});

export const FAKE_NOTE_SEARCH_TOOL = buildFakeTool({
  id: "obsidian.search",
  description: "Search the notes in the vault by keyword.",
  inputSchema: TEXT_OBJECT_SCHEMA,
  permissions: ["memory.read"],
  category: "notes",
  keywords: ["notes", "search", "vault"],
});

export const FAKE_NOTE_CREATE_TOOL = buildFakeTool({
  id: "obsidian.create_note",
  description: "Create a new note inside the Anton folder.",
  inputSchema: TEXT_OBJECT_SCHEMA,
  risk: "medium",
  permissions: ["files.write", "memory.write"],
  category: "notes",
  keywords: ["create", "notes", "write"],
});

export const FAKE_DISABLED_TOOL = buildFakeTool({
  id: "web.search",
  description: "Search the web.",
  inputSchema: TEXT_OBJECT_SCHEMA,
  category: "web",
  keywords: ["internet", "search"],
  enabled: false,
});

/** A single-segment ID, as the later `search_tools` tool needs. */
export const FAKE_SINGLE_SEGMENT_TOOL = buildFakeTool({
  id: "search_tools",
  description: "Find tools by keyword.",
  inputSchema: TEXT_OBJECT_SCHEMA,
  category: "system",
  keywords: ["discover", "tools"],
});

export const FAKE_TOOLS: readonly DefinedTool[] = [
  FAKE_TIME_TOOL,
  FAKE_NOTE_SEARCH_TOOL,
  FAKE_NOTE_CREATE_TOOL,
  FAKE_DISABLED_TOOL,
  FAKE_SINGLE_SEGMENT_TOOL,
];
