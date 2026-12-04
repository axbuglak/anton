/** Most tool IDs remembered per run. */
export const MAX_DISCOVERED_PER_RUN = 8;
/** Most runs tracked at once, so a leak of `end` calls cannot grow memory without bound. */
export const MAX_TRACKED_RUNS = 256;

/** In-memory record of the tools `search_tools` found, per run. */
export interface DiscoveryStore {
  record(runId: string, ids: readonly string[]): void;
  /** Most recently discovered first. Empty for an unknown run. */
  discovered(runId: string): readonly string[];
  end(runId: string): void;
}

export function createDiscoveryStore(): DiscoveryStore {
  // A Map iterates in insertion order, so its first key is the oldest tracked run.
  const idsByRun = new Map<string, readonly string[]>();

  function evictOldestRun(): void {
    const oldest = idsByRun.keys().next();
    if (!oldest.done) idsByRun.delete(oldest.value);
  }

  return {
    record(runId, ids) {
      if (ids.length === 0) return;
      const existing = idsByRun.get(runId);
      if (existing === undefined && idsByRun.size >= MAX_TRACKED_RUNS) evictOldestRun();
      const fresh = new Set(ids);
      const kept = (existing ?? []).filter((id) => !fresh.has(id));
      idsByRun.set(runId, [...fresh, ...kept].slice(0, MAX_DISCOVERED_PER_RUN));
    },
    discovered(runId) {
      return [...(idsByRun.get(runId) ?? [])];
    },
    end(runId) {
      idsByRun.delete(runId);
    },
  };
}
