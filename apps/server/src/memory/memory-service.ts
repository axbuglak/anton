import type { IndexSummary, Indexer, RunOptions, SearchHit, SearchService } from "@anton/memory";

export type ReindexResult =
  | { readonly outcome: "completed"; readonly summary: IndexSummary }
  | { readonly outcome: "already_running" };

/** What the HTTP routes see. Absent entirely when no vault is configured. */
export interface MemoryService {
  /** Single-flight: a call while a run is going does not start a second one. */
  reindex(options?: RunOptions): Promise<ReindexResult>;
  search(query: string, limit?: number): readonly SearchHit[];
}

export function assembleMemoryService(deps: {
  readonly indexer: Indexer;
  readonly search: SearchService;
}): MemoryService {
  let running = false;
  return {
    async reindex(options) {
      if (running) {
        return { outcome: "already_running" };
      }
      running = true;
      try {
        return { outcome: "completed", summary: await deps.indexer.rebuildAll(options) };
      } finally {
        running = false;
      }
    },
    search: (query, limit) => deps.search.search(query, limit),
  };
}
