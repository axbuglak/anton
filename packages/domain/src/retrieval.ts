// Retrieval into context (P4-08, ADR-0035): the plain data a retriever hands to the context
// builder. Pure vocabulary, no I/O. `text` is untrusted note or memory content: whoever shows it to
// a model must frame it as data.

export const RETRIEVAL_SOURCE_TYPES = ["note", "memory"] as const;
export type RetrievalSourceType = (typeof RETRIEVAL_SOURCE_TYPES)[number];

/**
 * Closed set, chosen by code and never by content. `assistant-created note` is a note under
 * `Anton/` (the assistant may have written it from web or mail text), `model-inferred memory` a
 * confirmed memory whose origin is not a direct user statement. Both are lower trust.
 */
export const RETRIEVAL_TRUST_LABELS = [
  "user-authored note",
  "assistant-created note",
  "stored memory",
  "model-inferred memory",
] as const;
export type RetrievalTrustLabel = (typeof RETRIEVAL_TRUST_LABELS)[number];

export interface RetrievalItem {
  readonly sourceType: RetrievalSourceType;
  /** Vault-relative note path, or a memory id. */
  readonly sourceRef: string;
  readonly title?: string;
  readonly headingPath?: string;
  /** A bounded excerpt. Untrusted. */
  readonly text: string;
  readonly trust: RetrievalTrustLabel;
  /** Note modification time or memory update time, UTC ISO. */
  readonly timestamp: string;
  /** Higher is better. Only comparable within one source type. */
  readonly score: number;
  /** Note chunk id. Null for a memory. */
  readonly chunkId: string | null;
  /** sha256 hex of the note chunk text. Null for a memory. */
  readonly contentHash: string | null;
}

/** What is stored about an injected item: ids and hashes only, never text. */
export interface RunSource {
  readonly runId: string;
  /** 1-based position in the injected list. */
  readonly ordinal: number;
  readonly sourceType: RetrievalSourceType;
  readonly sourceRef: string;
  readonly chunkId: string | null;
  readonly contentHash: string | null;
}

export type NewRunSource = Omit<RunSource, "runId" | "ordinal">;

export interface RetrievalRequest {
  /**
   * What to look for. Built from the user's own words only (the latest user message and a few
   * earlier user messages), never from assistant text, tool results or earlier retrieved text.
   */
  readonly queryText: string;
  /** Hard cap on the list. */
  readonly maxItems: number;
}

/**
 * Finds a few relevant notes and confirmed memories for a question (Strategy: a keyword retriever
 * today, a hybrid one later). A deterministic read of the index: no tools, no writes, no model call.
 * Best first: direct note passages before memories (spec 7.9).
 */
export interface Retriever {
  retrieve(request: RetrievalRequest): readonly RetrievalItem[];
}
