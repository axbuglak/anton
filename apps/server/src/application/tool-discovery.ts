import {
  SEARCH_TOOLS_ID,
  createDiscoveryStore,
  createSearchToolsTool,
  createToolSelector,
} from "@anton/agent-runtime";
import type { ToolDiscoveryConfig, ToolSelector } from "@anton/agent-runtime";
import type { Permission } from "@anton/domain";
import type { ToolMetadata, ToolRegistry } from "@anton/tool-registry";

export const TOOL_DISCOVERY_CAP_MESSAGE =
  "The essential tools and search_tools do not fit in the offered tool cap.";

export const TOOL_DISCOVERY_DUPLICATE_MESSAGE =
  "search_tools is already registered: tool discovery must be created exactly once per registry.";

export interface ToolDiscoverySetup {
  readonly registry: ToolRegistry;
  readonly maxOffered: number;
  /** Always offered when permitted. Empty until a tool is marked essential. */
  readonly essentialToolIds?: readonly string[];
  readonly grantedPermissions: ReadonlySet<Permission>;
  /** Integration health (P7-06): a tool for which this is false is not offered or found. */
  readonly isHealthy?: (tool: ToolMetadata) => boolean;
}

/**
 * Builds the one selector of the server over one `DiscoveryStore`, shared with `search_tools` so
 * what the tool finds is what the selector offers next round.
 *
 * `search_tools` is registered only when another tool exists: with an empty registry (production
 * until P3-07) it would be the single offered tool and every request would carry a `tools` key.
 * Register every other tool BEFORE calling this: tools added afterwards are not covered by the
 * "only when another tool exists" rule, so an initially empty registry never gets `search_tools`.
 * Throws when `search_tools` is already registered: its store would differ from the one the
 * selector reads, and discovery would silently find nothing.
 * Throws a fixed-message error at start-up when the essential tools plus `search_tools` exceed
 * the cap, since no discovered tool could ever fit.
 */
export function createToolDiscovery(setup: ToolDiscoverySetup): ToolSelector {
  const essentialToolIds = setup.essentialToolIds ?? [];
  if (essentialToolIds.length + 1 > setup.maxOffered) {
    throw new Error(TOOL_DISCOVERY_CAP_MESSAGE);
  }
  const config: ToolDiscoveryConfig = {
    maxOffered: setup.maxOffered,
    essentialToolIds,
    searchToolId: SEARCH_TOOLS_ID,
    ...(setup.isHealthy === undefined ? {} : { isHealthy: setup.isHealthy }),
  };
  if (setup.registry.get(SEARCH_TOOLS_ID) !== undefined) {
    throw new Error(TOOL_DISCOVERY_DUPLICATE_MESSAGE);
  }
  const store = createDiscoveryStore();
  if (setup.registry.list().length > 0) {
    setup.registry.register(
      createSearchToolsTool({
        catalog: setup.registry,
        store,
        config,
        grantedPermissions: setup.grantedPermissions,
      }),
    );
  }
  return createToolSelector({ catalog: setup.registry, store, config });
}
