import type { ToolCatalog } from "@anton/tool-registry";
import type { DiscoveryStore } from "./discovery-store.js";
import { selectTools } from "./select-tools.js";
import type { ToolDiscoveryConfig, ToolSelector } from "./types.js";

export interface ToolSelectorDeps {
  readonly catalog: Pick<ToolCatalog, "get" | "list" | "search" | "listForModel">;
  readonly store: DiscoveryStore;
  readonly config: ToolDiscoveryConfig;
}

/** Keyword-based Strategy: `selectTools` plus the tools this run has already discovered. */
export function createToolSelector(deps: ToolSelectorDeps): ToolSelector {
  const { catalog, store, config } = deps;
  return {
    select: (query) => selectTools(query, catalog, config, store.discovered(query.runId)),
    endRun: (runId) => {
      store.end(runId);
    },
  };
}
