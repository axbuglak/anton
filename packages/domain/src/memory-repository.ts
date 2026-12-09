import type {
  MemoryActor,
  MemoryCategory,
  MemoryEvent,
  MemoryOrigin,
  MemoryRecord,
  MemoryReviewStatus,
  MemorySource,
} from "./memory-record.js";
import type { Page, PageRequest } from "./pagination.js";
import type { Clock, IdGenerator } from "./ports.js";

/**
 * What a caller may state about a new memory. There is no review status and no confidence: the
 * repository derives both from `origin` with `provenanceDefaults`, so no caller can pick them.
 * `content` must already be the output of `normalizeMemoryContent`.
 */
export interface NewMemory {
  readonly content: string;
  readonly category: MemoryCategory;
  readonly origin: MemoryOrigin;
  readonly source: MemorySource;
  readonly actor: MemoryActor;
}

export interface MemoryPatch {
  /** Must be the output of `normalizeMemoryContent`. */
  readonly content?: string;
  readonly category?: MemoryCategory;
}

export interface MemoryListFilter {
  /** Absent means every status except `rejected`, so a rejected memory never shows by default. */
  readonly status?: MemoryReviewStatus;
  readonly category?: MemoryCategory;
}

export interface MemorySearchHit {
  readonly id: string;
  readonly content: string;
  readonly category: MemoryCategory;
  readonly origin: MemoryOrigin;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Higher is better. Comparable within one result list only. */
  readonly score: number;
}

export type MemoryStatusCounts = Readonly<Record<MemoryReviewStatus, number>>;

/**
 * Synchronous like the other repositories. Throws `MemoryRecordError` (`memory_not_found`,
 * `invalid_memory`, `duplicate_memory`, `invalid_transition`) and `RepositoryError`
 * (`invalid_cursor`, `invalid_page_limit`, `corrupt_row`). Every write also appends one
 * `memory_events` row in the same transaction.
 */
export interface MemoryRepository {
  /**
   * Status and confidence come from `provenanceDefaults(origin)`. Throws `duplicate_memory` when
   * a non-rejected memory with the same comparison key exists.
   */
  create(input: NewMemory): MemoryRecord;
  get(id: string): MemoryRecord | null;
  /** Newest first (`createdAt` DESC, `id` DESC). */
  list(filter: MemoryListFilter, request: PageRequest): Page<MemoryRecord>;
  /**
   * The memory with the same comparison key: a non-rejected one if it exists, else the newest
   * rejected one, else null. Used for the duplicate policy before creating.
   */
  findIdentical(content: string): MemoryRecord | null;
  /**
   * Changes content and/or category. The review status after a content edit follows
   * `statusAfterEdit(current, actor)`. An empty patch or an equal-content patch is `invalid_memory`.
   * Throws `duplicate_memory` when the new text equals another non-rejected memory.
   */
  edit(id: string, patch: MemoryPatch, actor: MemoryActor): MemoryRecord;
  /** Only the transitions of `REVIEW_TRANSITIONS`; anything else is `invalid_transition`. */
  setReviewStatus(id: string, next: MemoryReviewStatus, actor: MemoryActor): MemoryRecord;
  /** Removes the row and its search entry. The audit rows stay. Throws `memory_not_found`. */
  delete(id: string, actor: MemoryActor): void;
  /** Confirmed memories only. All terms must match. Never returns pending or rejected rows. */
  search(terms: readonly string[], limit: number): readonly MemorySearchHit[];
  /** Like `search`, but a memory matching ANY term qualifies, best first. For retrieval (P4-08). */
  searchAny(terms: readonly string[], limit: number): readonly MemorySearchHit[];
  countByStatus(): MemoryStatusCounts;
  /** True when at least one confirmed memory exists. O(1): it stops at the first row. */
  hasConfirmed(): boolean;
  /** Oldest first. Works for a deleted memory too. */
  listEvents(memoryId: string): readonly MemoryEvent[];
}

export interface MemoryRepositoryDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Lowercase hex SHA-256 of the text. Injected because the domain has no Node API. Audit rows hold only this. */
  readonly hashContent: (text: string) => string;
}
