import type { ToolCatalog } from "@anton/tool-registry";
import type { ToolSelector } from "../discovery/types.js";

/**
 * The selector used when no discovery is configured: every enabled, permitted tool, as the loop
 * offered them before P3-06. Adapter from a catalog to the `ToolSelector` contract. The loop and
 * the server both build it, so the first request's tools are priced and sent from one source.
 */
export function createCatalogSelector(catalog: Pick<ToolCatalog, "listForModel">): ToolSelector {
  return {
    select: ({ grantedPermissions }) => catalog.listForModel({ grantedPermissions }),
    endRun: () => undefined,
  };
}
