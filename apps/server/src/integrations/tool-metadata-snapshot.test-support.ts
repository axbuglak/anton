import type { ToolRegistry } from "@anton/tool-registry";

/** Stable view of every registered tool: ids, risk, permissions, timeouts, source and schema. */
export function assembleToolSnapshot(registry: ToolRegistry): unknown {
  return registry.list().map((tool) => ({
    id: tool.id,
    name: tool.name,
    risk: tool.risk,
    permissions: [...tool.permissions],
    timeoutMs: tool.timeoutMs,
    enabled: tool.enabled,
    source: tool.source,
    version: tool.version,
    category: tool.category ?? null,
    keywords: [...tool.keywords],
    inputSchema: tool.inputSchema,
    description: tool.description,
  }));
}
