import type { Permission } from "@anton/domain";
import type { ModelFacingTool, ToolMetadata } from "@anton/tool-registry";

export const SEARCH_TOOLS_ID = "search_tools";
export const DEFAULT_MAX_OFFERED_TOOLS = 12;
export const TOOL_DISCOVERY_LIMITS = { min: 1, max: 64 } as const;
/** Cap on query terms taken from one user text, so scoring cost is bounded. */
export const MAX_QUERY_TERMS = 32;

export interface ToolSelectionQuery {
  readonly runId: string;
  readonly userText: string;
  readonly grantedPermissions: ReadonlySet<Permission>;
}

/** Strategy: chooses the tools offered to the model for one request. A better selector can replace it. */
export interface ToolSelector {
  /** Deterministic, never longer than the configured cap. */
  select(query: ToolSelectionQuery): readonly ModelFacingTool[];
  /** Frees per-run state. Safe to call for an unknown run. */
  endRun(runId: string): void;
}

export interface ToolDiscoveryConfig {
  /** Cap on tools per request, essential and discovered ones included. */
  readonly maxOffered: number;
  /** Always offered when enabled and permitted. */
  readonly essentialToolIds: readonly string[];
  readonly searchToolId: string;
  /** Hook for integration health (P7-06). Absent means every tool is healthy. */
  readonly isHealthy?: (tool: ToolMetadata) => boolean;
}
