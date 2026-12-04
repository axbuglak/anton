import type { ModelFacingTool, ToolCatalog } from "@anton/tool-registry";
import { listEligibleTools } from "./eligibility.js";
import { expandQueryTerms } from "./query-terms.js";
import type { ToolDiscoveryConfig, ToolSelectionQuery } from "./types.js";

/** Plain code-unit order: the same on every machine, unlike `localeCompare`. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * Pure and deterministic: essential tools first, then discovered ones (most recent first), then
 * keyword matches by score with an ID tiebreak. Only enabled, permitted, healthy tools; never more
 * than `cfg.maxOffered`. When everything fits, all tools are offered and `search_tools` is left
 * out, because there is nothing to search for.
 */
export function selectTools(
  query: ToolSelectionQuery,
  catalog: Pick<ToolCatalog, "get" | "list" | "search" | "listForModel">,
  cfg: ToolDiscoveryConfig,
  discoveredIds: readonly string[],
): readonly ModelFacingTool[] {
  const eligible = new Set(
    listEligibleTools(catalog, query.grantedPermissions, cfg).map((tool) => tool.id),
  );
  const allButSearch = [...eligible].filter((id) => id !== cfg.searchToolId);

  const chosen =
    allButSearch.length <= cfg.maxOffered
      ? allButSearch
      : prioritized(query, catalog, cfg, discoveredIds, eligible).slice(0, cfg.maxOffered);

  return catalog
    .listForModel({ grantedPermissions: query.grantedPermissions, ids: chosen })
    .toSorted((left, right) => compareCodeUnits(left.name, right.name));
}

/** Eligible ids in the order they win a place under the cap, without duplicates. */
function prioritized(
  query: ToolSelectionQuery,
  catalog: Pick<ToolCatalog, "search">,
  cfg: ToolDiscoveryConfig,
  discoveredIds: readonly string[],
  eligible: ReadonlySet<string>,
): readonly string[] {
  const ordered = new Set<string>();
  const add = (id: string): void => {
    if (eligible.has(id)) ordered.add(id);
  };

  cfg.essentialToolIds.filter((id) => id !== cfg.searchToolId).forEach(add);
  add(cfg.searchToolId);
  discoveredIds.filter((id) => id !== cfg.searchToolId).forEach(add);

  const terms = expandQueryTerms(query.userText);
  if (terms.length > 0) {
    // Hits come back ranked by score, ties by id. Eligibility is re-applied by `add`.
    const hits = catalog.search({
      text: terms.join(" "),
      enabledOnly: true,
      grantedPermissions: query.grantedPermissions,
    });
    hits
      .map((hit) => hit.metadata.id)
      .filter((id) => id !== cfg.searchToolId)
      .forEach(add);
  }
  return [...ordered];
}
