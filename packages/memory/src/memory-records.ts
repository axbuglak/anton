import {
  DEFAULT_DENIED_MEMORY_TOPICS,
  memoryMatchKey,
  MAX_PENDING_MEMORIES,
  MemoryRecordError,
  isTopicDenied,
  normalizeMemoryContent,
  quotesUserStatement,
} from "@anton/domain";
import type {
  MemoryCategory,
  MemoryListFilter,
  MemoryOrigin,
  MemoryRecord,
  MemoryRepository,
  MemorySearchHit,
  MemoryStatusCounts,
  MemoryTopic,
  Page,
  PageRequest,
  StoredMessage,
} from "@anton/domain";
import { toSearchTerms } from "./search-query.js";

export const DEFAULT_MEMORY_SEARCH_LIMIT = 8;
export const MAX_MEMORY_SEARCH_LIMIT = 20;

export const REMEMBER_REFUSAL_CODES = [
  "topic_denied",
  "secret_refused",
  "invalid_content",
  "review_queue_full",
  "rejected_before",
] as const;
export type RememberRefusalCode = (typeof REMEMBER_REFUSAL_CODES)[number];

export interface RememberRequest {
  /** Model text: untrusted. */
  readonly content: string;
  readonly category: MemoryCategory;
  /** The model's own label for what the memory is about. */
  readonly topic: MemoryTopic;
  /** The conversation the call runs in. Comes from the run, never from the model. */
  readonly conversationId: string;
  /**
   * The user message of the CURRENT run, found by the application. Undefined when it cannot be
   * found. The service still verifies it: the model never supplies or influences this value.
   */
  readonly sourceMessage: StoredMessage | undefined;
}

export type RememberOutcome =
  | { readonly outcome: "saved"; readonly memory: MemoryRecord }
  | { readonly outcome: "already_exists"; readonly memory: MemoryRecord }
  | { readonly outcome: "refused"; readonly code: RememberRefusalCode };

export interface MemoryRecordServiceDeps {
  readonly repository: MemoryRepository;
  /** True for text that looks like a key, token or password. Injected so `memory` imports no runtime package. */
  readonly looksLikeSecret: (text: string) => boolean;
  /** Topics `remember` refuses. `credentials` is always refused on top of this. */
  readonly deniedTopics?: ReadonlySet<MemoryTopic>;
}

/** Everything the tools and the HTTP routes may do with memory records (ADR-0034). */
export interface MemoryRecordService {
  /** The tool path (actor `tool`). Never creates a confirmed memory unless the user's own message contains the text. */
  remember(request: RememberRequest): RememberOutcome;
  get(id: string): MemoryRecord;
  list(filter: MemoryListFilter, request: PageRequest): Page<MemoryRecord>;
  /** User edit through the API. Throws `MemoryRecordError`. */
  edit(id: string, patch: { content?: string; category?: MemoryCategory }): MemoryRecord;
  confirm(id: string): MemoryRecord;
  reject(id: string): MemoryRecord;
  delete(id: string): void;
  /** Confirmed memories only. */
  search(query: string, limit?: number): readonly MemorySearchHit[];
  counts(): MemoryStatusCounts;
}

export function createMemoryRecordService(deps: MemoryRecordServiceDeps): MemoryRecordService {
  const { repository } = deps;
  const denied: ReadonlySet<MemoryTopic> =
    deps.deniedTopics ?? new Set(DEFAULT_DENIED_MEMORY_TOPICS);

  function originOf(request: RememberRequest, content: string): MemoryOrigin {
    return quotesUserStatement(request.sourceMessage, request.conversationId, content)
      ? "direct_user_statement"
      : "model_inference";
  }

  return {
    remember(request) {
      if (isTopicDenied(request.topic, denied)) return { outcome: "refused", code: "topic_denied" };
      const content = normalizeMemoryContent(request.content);
      // Punctuation-only text ("...", "???") has an empty comparison key: refuse it, never throw.
      if (content === null || memoryMatchKey(content) === "") {
        return { outcome: "refused", code: "invalid_content" };
      }
      if (deps.looksLikeSecret(content)) return { outcome: "refused", code: "secret_refused" };
      const origin = originOf(request, content);

      const identical = repository.findIdentical(content);
      if (identical !== null && identical.reviewStatus !== "rejected") {
        // Nothing is promoted silently: an existing pending memory stays pending.
        return { outcome: "already_exists", memory: identical };
      }
      // The user rejected exactly this. A model inference must not bring it back; the user's own
      // new statement may.
      if (identical !== null && origin !== "direct_user_statement") {
        return { outcome: "refused", code: "rejected_before" };
      }
      if (
        origin !== "direct_user_statement" &&
        repository.countByStatus().pending_review >= MAX_PENDING_MEMORIES
      ) {
        return { outcome: "refused", code: "review_queue_full" };
      }

      const source =
        origin === "direct_user_statement" && request.sourceMessage !== undefined
          ? {
              type: "message" as const,
              ref: request.sourceMessage.id,
              conversationId: request.conversationId,
            }
          : { type: "conversation" as const, ref: request.conversationId, conversationId: null };
      try {
        return {
          outcome: "saved",
          memory: repository.create({
            content,
            category: request.category,
            origin,
            source,
            actor: "tool",
          }),
        };
      } catch (error) {
        // A concurrent identical save: report the existing one instead of failing the call.
        if (error instanceof MemoryRecordError && error.code === "duplicate_memory") {
          const existing = repository.findIdentical(content);
          if (existing !== null) return { outcome: "already_exists", memory: existing };
        }
        throw error;
      }
    },

    get(id) {
      const record = repository.get(id);
      if (record === null) throw new MemoryRecordError("memory_not_found");
      return record;
    },

    list: (filter, request) => repository.list(filter, request),

    edit(id, patch) {
      const change: { content?: string; category?: MemoryCategory } = {};
      if (patch.content !== undefined) {
        const content = normalizeMemoryContent(patch.content);
        if (content === null) throw new MemoryRecordError("invalid_memory");
        if (deps.looksLikeSecret(content)) throw new MemoryRecordError("content_refused");
        change.content = content;
      }
      if (patch.category !== undefined) change.category = patch.category;
      // The user is the reviewer: their edit keeps the review status (ADR-0034).
      return repository.edit(id, change, "user");
    },

    confirm: (id) => repository.setReviewStatus(id, "confirmed", "user"),
    reject: (id) => repository.setReviewStatus(id, "rejected", "user"),
    delete: (id) => {
      repository.delete(id, "user");
    },

    search(query, limit) {
      const terms = toSearchTerms(query);
      if (terms.length === 0) return [];
      const bounded = Math.min(
        MAX_MEMORY_SEARCH_LIMIT,
        Math.max(1, limit ?? DEFAULT_MEMORY_SEARCH_LIMIT),
      );
      return repository.search(terms, bounded);
    },

    counts: () => repository.countByStatus(),
  };
}
