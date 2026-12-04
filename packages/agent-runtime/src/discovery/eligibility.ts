import type { Permission } from "@anton/domain";
import type { ToolCatalog, ToolMetadata } from "@anton/tool-registry";
import type { ToolDiscoveryConfig } from "./types.js";

const ALWAYS_HEALTHY = (): boolean => true;

/**
 * Tools the model may be shown: enabled, every required permission granted (an empty set keeps
 * only tools that need none) and healthy. One definition for the selector and `search_tools`.
 */
export function listEligibleTools(
  catalog: Pick<ToolCatalog, "list">,
  grantedPermissions: ReadonlySet<Permission>,
  config: Pick<ToolDiscoveryConfig, "isHealthy">,
): readonly ToolMetadata[] {
  const isHealthy = config.isHealthy ?? ALWAYS_HEALTHY;
  return catalog.list({ enabledOnly: true, grantedPermissions }).filter(isHealthy);
}
