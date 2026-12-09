export { MemoryIndexError, MEMORY_INDEX_ERROR_CODES } from "./errors.js";
export type { MemoryIndexErrorCode } from "./errors.js";
export {
  DEFAULT_MAX_NOTES_PER_RUN,
  INDEX_VERSION,
  SHRINK_GUARD_MIN_NOTES,
  SHRINK_GUARD_RATIO,
  createIndexer,
} from "./indexer.js";
export type {
  IndexNoteOutcome,
  IndexSummary,
  Indexer,
  IndexerDeps,
  RunOptions,
} from "./indexer.js";
export { NOTE_SOURCE_ERROR_CODES, NoteSourceError, WATCH_ERROR_CODES } from "./ports.js";
export type {
  AnalyzedNote,
  NoteAnalyzer,
  NoteListResult,
  NoteListing,
  NoteSource,
  NoteSourceErrorCode,
  NoteText,
  VaultChangeListener,
  VaultChangeSource,
  WatchErrorCode,
} from "./ports.js";
export { MAX_QUERY_CHARS, MAX_QUERY_TERMS, MAX_TERM_CHARS, toSearchTerms } from "./search-query.js";
export {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  MAX_SNIPPET_CHARS,
  createSearchService,
} from "./search-service.js";
export type { SearchHit, SearchService } from "./search-service.js";
export { IndexQueueFullError, MAX_QUEUED_NOTES, serializeIndexer } from "./serialized-indexer.js";
export {
  DEFAULT_WATCH_BACKOFF_INITIAL_MS,
  DEFAULT_WATCH_BACKOFF_MAX_MS,
  DEFAULT_WATCH_MAX_DELAY_MS,
  DEFAULT_WATCH_COOLDOWN_MS,
  DEFAULT_WATCH_HEALTHY_MS,
  DEFAULT_WATCH_MAX_PENDING,
  DEFAULT_WATCH_MIN_SCAN_INTERVAL_MS,
  DEFAULT_WATCH_SAFETY_SCAN_MS,
  DEFAULT_WATCH_CLOSE_WAIT_MS,
  DEFAULT_WATCH_QUIET_MS,
  MEMORY_STATUS_ERROR_CODES,
  createVaultWatcher,
} from "./vault-watcher.js";
export type {
  MemoryStatusErrorCode,
  ScanReason,
  VaultWatcher,
  VaultWatcherDeps,
  WatcherState,
} from "./vault-watcher.js";
export {
  DEFAULT_MEMORY_SEARCH_LIMIT,
  MAX_MEMORY_SEARCH_LIMIT,
  REMEMBER_REFUSAL_CODES,
  createMemoryRecordService,
} from "./memory-records.js";
export type {
  MemoryRecordService,
  MemoryRecordServiceDeps,
  RememberOutcome,
  RememberRefusalCode,
  RememberRequest,
} from "./memory-records.js";
export {
  MAX_EXCERPT_CHARS,
  MAX_PASSAGES_PER_NOTE,
  ASSISTANT_NOTE_TRUST_LABEL,
  INFERRED_MEMORY_TRUST_LABEL,
  MEMORY_TRUST_LABEL,
  NOTE_TRUST_LABEL,
  createKeywordRetriever,
} from "./retriever.js";
export type { RetrieverDeps } from "./retriever.js";
export { toRetrievalTerms } from "./retrieval-terms.js";
