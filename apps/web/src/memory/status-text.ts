import type { MemoryStatusErrorCodeDto, MemoryStatusResponse } from "@anton/shared";

// Fixed words per code. A path or note text never reaches the panel: the server sends codes only.
export const ERROR_CODE_TEXT: Record<MemoryStatusErrorCodeDto, string> = {
  vault_unavailable: "The vault folder could not be read.",
  too_many_notes: "The vault has more notes than the index limit.",
  too_deep: "The vault has folders nested deeper than the limit.",
  listing_failed: "The list of notes could not be read.",
  vault_empty_refused: "The vault looked empty, so the index was kept instead of being emptied.",
  watch_failed: "Watching the vault for changes failed.",
  watch_limit: "The system limit for watched folders was reached.",
  scan_failed: "A scan of the vault failed.",
  index_failed: "Some notes could not be indexed.",
};

export const WATCHER_TEXT: Record<MemoryStatusResponse["watcher"], string> = {
  running: "Running: changes in the vault are picked up automatically.",
  degraded:
    "Degraded: watching failed and is being retried. A periodic scan keeps the index close.",
  disabled: "Off: the index updates on startup and when you press Reindex.",
};

export const TRIGGER_TEXT = {
  startup: "at startup",
  watcher: "by the watcher",
  manual: "by a manual reindex",
} as const;
