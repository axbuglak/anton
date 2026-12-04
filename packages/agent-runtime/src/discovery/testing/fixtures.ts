import type { Permission } from "@anton/domain";
import { createToolRegistry, validateToolMetadata } from "@anton/tool-registry";
import type { DefinedTool, ToolRegistry } from "@anton/tool-registry";
import { DEFAULT_MAX_OFFERED_TOOLS, SEARCH_TOOLS_ID } from "../types.js";
import type { ToolDiscoveryConfig } from "../types.js";

export interface FixtureToolSpec {
  readonly id: string;
  readonly description?: string;
  readonly keywords?: readonly string[];
  readonly category?: string;
  readonly permissions?: readonly Permission[];
  readonly enabled?: boolean;
}

const EMPTY_OBJECT_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

/** A tool with metadata only: discovery never executes the tools it offers. */
export function fixtureTool(spec: FixtureToolSpec): DefinedTool {
  const metadata = validateToolMetadata({
    id: spec.id,
    description: spec.description ?? `Fixture tool ${spec.id}.`,
    inputSchema: EMPTY_OBJECT_SCHEMA,
    risk: "low",
    permissions: spec.permissions ?? [],
    timeoutMs: 1000,
    enabled: spec.enabled ?? true,
    source: "native",
    ...(spec.keywords === undefined ? {} : { keywords: spec.keywords }),
    ...(spec.category === undefined ? {} : { category: spec.category }),
  });
  return {
    metadata,
    implementation: {
      parseInput: () => ({ ok: false, issues: [] }),
      execute: () => Promise.resolve(null),
    },
  };
}

export function registryOf(tools: readonly DefinedTool[]): ToolRegistry {
  const registry = createToolRegistry();
  for (const tool of tools) registry.register(tool);
  return registry;
}

export function configOf(overrides: Partial<ToolDiscoveryConfig> = {}): ToolDiscoveryConfig {
  return {
    maxOffered: DEFAULT_MAX_OFFERED_TOOLS,
    essentialToolIds: [],
    searchToolId: SEARCH_TOOLS_ID,
    ...overrides,
  };
}

/** Obsidian-like tools carrying keywords in several languages. */
export const NOTES_TOOLS: readonly DefinedTool[] = [
  fixtureTool({
    id: "obsidian.search",
    description: "Search the notes vault.",
    keywords: ["notes", "notiz", "vault", "suche", "search"],
    category: "obsidian",
  }),
  fixtureTool({
    id: "obsidian.read",
    description: "Read one note.",
    keywords: ["notes", "notiz", "read", "lesen"],
    category: "obsidian",
  }),
  fixtureTool({
    id: "clock.now",
    description: "Current time.",
    keywords: ["time", "uhrzeit"],
    category: "clock",
  }),
];

/** Small deterministic generator (mulberry32) for the seeded tests. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
  }
  return copy;
}
