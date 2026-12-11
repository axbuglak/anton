import type { JsonObject, Permission } from "@anton/domain";
import type { DefinedTool, ToolImplementation } from "./tool-implementation.js";
import type { ToolMetadata } from "./tool-metadata.js";

/** Structurally the provider ToolDefinition. Declared here because tool-registry may not import model-providers. */
export interface ModelFacingTool {
  /** The tool ID. The provider adapter encodes it for the wire. */
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

/**
 * A tool is eligible when every permission it requires is in `grantedPermissions`.
 * A tool that requires nothing is always eligible. Omitting the set means no permission filter.
 *
 * The filters of `list` and `search` are optional because they serve the application. The
 * model-facing `search_tools` tool (P3-06) MUST pass `enabledOnly: true` and the run's
 * `grantedPermissions`, or it would show the model tools it may not call. `listForModel` makes
 * this impossible to forget: its permission set is required.
 */
export interface ToolFilter {
  readonly enabledOnly?: boolean;
  readonly category?: string;
  readonly grantedPermissions?: ReadonlySet<Permission>;
}

export interface ToolSearchQuery extends ToolFilter {
  readonly text?: string;
  readonly limit?: number;
}

export interface ToolSearchHit {
  readonly metadata: ToolMetadata;
  readonly score: number;
}

export interface ResolvedTool {
  readonly metadata: ToolMetadata;
  readonly implementation: ToolImplementation;
}

/** Filter of `listForModel`. The permission set is required: default deny. */
export interface ModelToolFilter {
  /** Pass `new Set()` to grant nothing. Only tools that need no permission are listed then. */
  readonly grantedPermissions: ReadonlySet<Permission>;
  readonly ids?: readonly string[];
}

/** Read side, used by the runtime. The runtime never imports a concrete tool. */
export interface ToolCatalog {
  /** Includes disabled tools. */
  get(id: string): ToolMetadata | undefined;
  /** Metadata plus implementation. Includes disabled tools: the caller checks `enabled`. */
  resolve(id: string): ResolvedTool | undefined;
  /** Sorted by ID. */
  list(filter?: ToolFilter): readonly ToolMetadata[];
  /** Ranked by score, ties broken by ID, so the order is deterministic. */
  search(query: ToolSearchQuery): readonly ToolSearchHit[];
  /**
   * Enabled tools whose required permissions are all granted, sorted by ID. `ids` narrows the
   * list to those tools. A call without a permission set (only possible from untyped JS) returns
   * nothing, never everything.
   */
  listForModel(filter: ModelToolFilter): readonly ModelFacingTool[];
}

/** Write side, used by the composition root. */
export interface ToolRegistry extends ToolCatalog {
  /**
   * Throws ToolRegistryError: invalid_tool_definition (also for a value that is not a tool at
   * all), duplicate_tool_id, registry_full. Keeps its own frozen copy of the implementation.
   * Accepts any native or mcp metadata that passes `validateToolMetadata`.
   */
  register(tool: DefinedTool): void;
  /**
   * Takes effect on the next read. Throws ToolRegistryError: invalid_tool_definition when
   * `enabled` is not a boolean (checked first), unknown_tool.
   */
  setEnabled(id: string, enabled: boolean): void;
  /**
   * Records the owner's choice for a tool id that may not be registered yet (an MCP tool that is
   * not connected, or waits for review): the flag is applied the moment a tool with that id is
   * registered, and survives unregister and register. A registered tool changes at once, like
   * `setEnabled`. Throws ToolRegistryError `invalid_tool_definition` for a non-boolean.
   */
  setEnabledPreference(id: string, enabled: boolean): void;
  /**
   * Removes a tool for good (a dynamic provider such as MCP whose server dropped it or changed
   * its schema). Returns false when no such tool exists. A call already resolved keeps its own
   * copy of the implementation; the next `resolve` finds nothing. Native tools are never removed.
   */
  unregister(id: string): boolean;
}
