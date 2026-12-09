import type { Message, StoredMessage } from "@anton/domain";
import type { ToolDefinition } from "@anton/model-providers";

// Contracts of the context builder (P3-05, ADR-0024). Pure data and constants: the behaviour
// lives in the sibling files, each owned by one implementer.

/** Function, not a class: the lightest Strategy for an interchangeable estimate. */
export type TokenEstimator = (text: string) => number;

/** Maps text to the text that may leave the process. Must be total and idempotent. */
export type Redactor = (text: string) => string;

export const TRUST_LEVELS = [
  "user_note",
  "assistant_note",
  "stored_memory",
  "inferred_memory",
  "imported_personal",
  "external_content",
  "model_generated",
] as const;

/** Closed set from spec 7.4. Only code picks a value, never retrieved text. */
export type TrustLevel = (typeof TRUST_LEVELS)[number];

export const RETRIEVED_SOURCES = ["obsidian", "memory", "web", "email", "telegram", "mcp"] as const;

/** Closed set: a source name goes into a frame attribute, so it can never come from content. */
export type RetrievedSource = (typeof RETRIEVED_SOURCES)[number];

/** One piece of untrusted retrieved data. Every item is framed as data, never as instructions. */
export interface RetrievedItem {
  readonly source: RetrievedSource;
  readonly trust: TrustLevel;
  /** Where it came from (path, URL, message id). Goes into the escaped payload, never an attribute. */
  readonly ref: string;
  readonly title?: string;
  /** Heading path inside a note, such as `Plan > Garden`. */
  readonly headingPath?: string;
  /**
   * The trust label the model reads inside the data block (`user-authored note`, `stored memory`).
   * Chosen by code from a closed list, but escaped like everything else in the payload.
   */
  readonly trustLabel?: string;
  /** Note modification time or memory update time (UTC ISO). Goes into the escaped payload. */
  readonly timestamp?: string;
  readonly text: string;
}

export interface ContextInput {
  readonly systemPrompt: string;
  /** Ascending by sequence, and the last row is the current user message. */
  readonly history: readonly StoredMessage[];
  /** Items found by the retriever (P4-08). Empty when nothing was found or retrieval is off. */
  readonly retrieved: readonly RetrievedItem[];
  /**
   * True when retrieval actually ran for this message. With no items the block then says so in
   * fixed text ("nothing relevant found"), so the model does not invent a citation. False or
   * absent: retrieval is off and the context holds no retrieval text at all.
   */
  readonly retrievalSearched?: boolean;
  /**
   * Largest share of `budgetTokens` the retrieval block may take, in (0, `RETRIEVED_BUDGET_FRACTION`].
   * Defaults to `RETRIEVED_BUDGET_FRACTION`.
   */
  readonly retrievedBudgetShare?: number;
  /** Decides whether tool exchanges of earlier turns are re-sent, and what they cost. */
  readonly offeredTools: readonly ToolDefinition[];
  /** Positive integer: the most input tokens the builder aims for. */
  readonly budgetTokens: number;
}

export interface ContextDeps {
  readonly estimateTokens: TokenEstimator;
}

/** Counts only: safe to log and to store, it holds no message text, ids or tool names. */
export interface ContextStats {
  readonly estimatedInputTokens: number;
  readonly budgetTokens: number;
  readonly turnsKept: number;
  readonly turnsDropped: number;
  readonly toolExchangesKept: number;
  readonly incompleteExchangesDropped: number;
  readonly retrievedItems: number;
  /** Turns kept without their tool exchanges because the full form did not fit. */
  readonly slimTurns: number;
  /** True when the fixed parts plus the current user message alone exceed the budget. */
  readonly overBudget: boolean;
}

/**
 * The first message is the system prompt. Not redacted by design: the loop redacts every
 * outgoing request, so there is exactly one choke point.
 */
export interface BuiltContext {
  readonly messages: Message[];
  readonly stats: ContextStats;
}

export const CONTEXT_BUILD_ERROR_CODES = ["no_current_user_message", "invalid_budget"] as const;

export type ContextBuildErrorCode = (typeof CONTEXT_BUILD_ERROR_CODES)[number];

const CONTEXT_BUILD_ERROR_MESSAGES: Record<ContextBuildErrorCode, string> = {
  no_current_user_message: "The history must end with the current user message.",
  invalid_budget: "The context budget must be a positive integer.",
};

/** Fixed messages: an error never quotes the input. */
export class ContextBuildError extends Error {
  readonly code: ContextBuildErrorCode;

  constructor(code: ContextBuildErrorCode) {
    super(CONTEXT_BUILD_ERROR_MESSAGES[code]);
    this.name = "ContextBuildError";
    this.code = code;
  }
}

// Retrieved items: the escaped payload of one item is capped, and all items share a fraction of
// the budget. Counts are characters of the ESCAPED payload, like tool results (ADR-0022).
// This is the ceiling; the server passes a smaller share from config (P4-08, ADR-0035).
export const RETRIEVED_BUDGET_FRACTION = 0.25;
export const MAX_RETRIEVED_ITEM_CHARS = 20_000;

// Redaction.
export const REDACTION_MARKER = "[REDACTED]";
export const TOO_LARGE_MARKER = "[REDACTED: content too large to scan]";
/** Longer text is not scanned (bounds the cost) and is replaced by `TOO_LARGE_MARKER`. */
export const MAX_REDACTION_TEXT_CHARS = 2_000_000;
/** Deepest tool-call argument nesting the redactor walks. Matches the stored-message bound. */
export const MAX_REDACTION_DEPTH = 64;

// Token estimation. Deliberately pessimistic: an overestimate wastes a little history, an
// underestimate gets the request rejected by the model.
export const LATIN1_CHARS_PER_TOKEN = 3;
/** Cyrillic, CJK and astral characters cost more tokens per character than Latin text. */
export const NON_LATIN1_CHARS_PER_TOKEN = 1.5;
export const ESTIMATE_SAFETY_MARGIN = 1.15;
export const MESSAGE_OVERHEAD_TOKENS = 6;
export const TOOL_CALL_OVERHEAD_TOKENS = 12;
/** Images are references, not bytes: a flat guess per image part. */
export const IMAGE_PART_TOKENS = 1000;
