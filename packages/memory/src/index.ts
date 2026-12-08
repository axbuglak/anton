export { MemoryIndexError, MEMORY_INDEX_ERROR_CODES } from "./errors.js";
export type { MemoryIndexErrorCode } from "./errors.js";
export { DEFAULT_MAX_NOTES_PER_RUN, INDEX_VERSION, createIndexer } from "./indexer.js";
export type {
  IndexNoteOutcome,
  IndexSummary,
  Indexer,
  IndexerDeps,
  RunOptions,
} from "./indexer.js";
export { NOTE_SOURCE_ERROR_CODES, NoteSourceError } from "./ports.js";
export type {
  AnalyzedNote,
  NoteAnalyzer,
  NoteListResult,
  NoteListing,
  NoteSource,
  NoteSourceErrorCode,
  NoteText,
} from "./ports.js";
export { MAX_QUERY_CHARS, MAX_QUERY_TERMS, MAX_TERM_CHARS, toSearchTerms } from "./search-query.js";
export {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  MAX_SNIPPET_CHARS,
  createSearchService,
} from "./search-service.js";
export type { SearchHit, SearchService } from "./search-service.js";
