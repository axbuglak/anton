import type { StoredMessage } from "./stored-message.js";

// Long-term memory records (P4-07, ADR-0034). Pure vocabulary and rules: no storage, no I/O.
// Nothing in here trusts the model. Origin, review status and confidence are decided by the
// application from facts it checked itself, through `provenanceDefaults` below.

export const MEMORY_CATEGORIES = ["semantic", "episodic"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_ORIGINS = ["direct_user_statement", "imported", "model_inference"] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

export const MEMORY_REVIEW_STATUSES = ["pending_review", "confirmed", "rejected"] as const;
export type MemoryReviewStatus = (typeof MEMORY_REVIEW_STATUSES)[number];

export const MEMORY_CONFIDENCES = ["high", "medium", "low"] as const;
export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number];

/** Where a memory came from: a user message, the conversation it was inferred in, or a vault note (imports). */
export const MEMORY_SOURCE_TYPES = ["message", "conversation", "note"] as const;
export type MemorySourceType = (typeof MEMORY_SOURCE_TYPES)[number];

/** Who caused a change. `tool` is the model through `memory.remember`, `user` the HTTP API. */
export const MEMORY_ACTORS = ["tool", "user", "system"] as const;
export type MemoryActor = (typeof MEMORY_ACTORS)[number];

export const MEMORY_EVENT_KINDS = [
  "created",
  "edited",
  "confirmed",
  "rejected",
  "deleted",
] as const;
export type MemoryEventKind = (typeof MEMORY_EVENT_KINDS)[number];

/**
 * What a memory is about, as declared by the caller of `memory.remember`. Only used by the
 * sensitive-topic guard and never stored. The label is a model claim, so it is a best-effort
 * filter, not a classifier (ADR-0034).
 */
export const MEMORY_TOPICS = [
  "general",
  "location",
  "health",
  "finance",
  "credentials",
  "government_id",
  "legal",
  "other_sensitive",
] as const;
export type MemoryTopic = (typeof MEMORY_TOPICS)[number];

export const DEFAULT_DENIED_MEMORY_TOPICS: readonly MemoryTopic[] = [
  "health",
  "finance",
  "credentials",
  "government_id",
  "legal",
  "other_sensitive",
];
/** Never storable, whatever the configuration says. */
export const ALWAYS_DENIED_MEMORY_TOPICS: readonly MemoryTopic[] = ["credentials"];

export const MAX_MEMORY_CONTENT_CHARS = 1000;
export const MIN_MEMORY_CONTENT_CHARS = 3;
/** Memories awaiting review that the tool may create before it is refused (a flood guard). */
export const MAX_PENDING_MEMORIES = 100;

export interface MemorySource {
  readonly type: MemorySourceType;
  /** Message id (`message`), conversation id (`conversation`) or note path (`note`). */
  readonly ref: string;
  /** The conversation of a `message` source. */
  readonly conversationId: string | null;
}

export interface MemoryRecord {
  readonly id: string;
  readonly content: string;
  readonly category: MemoryCategory;
  readonly origin: MemoryOrigin;
  readonly confidence: MemoryConfidence;
  readonly reviewStatus: MemoryReviewStatus;
  readonly source: MemorySource;
  /** UTC ISO string. */
  readonly createdAt: string;
  /** UTC ISO string. */
  readonly updatedAt: string;
}

/** One audit row. Ids, statuses and content hashes only: never the text. */
export interface MemoryEvent {
  readonly memoryId: string;
  readonly kind: MemoryEventKind;
  readonly actor: MemoryActor;
  readonly fromStatus: MemoryReviewStatus | null;
  readonly toStatus: MemoryReviewStatus | null;
  readonly contentHash: string | null;
  readonly previousContentHash: string | null;
  readonly at: string;
}

// --- Errors ----------------------------------------------------------------------------------

export const MEMORY_RECORD_ERROR_CODES = [
  "memory_not_found",
  "invalid_memory",
  "content_refused",
  "duplicate_memory",
  "invalid_transition",
] as const;
export type MemoryRecordErrorCode = (typeof MEMORY_RECORD_ERROR_CODES)[number];

// Fixed text per code: a memory's content and ids are personal data and never enter a message.
const MEMORY_ERROR_MESSAGES: Record<MemoryRecordErrorCode, string> = {
  memory_not_found: "Memory not found.",
  invalid_memory: "The memory text or fields are not valid.",
  content_refused: "The memory text looks like a secret and cannot be stored.",
  duplicate_memory: "An identical memory already exists.",
  invalid_transition: "The review status change is not allowed.",
};

export class MemoryRecordError extends Error {
  readonly code: MemoryRecordErrorCode;

  constructor(code: MemoryRecordErrorCode) {
    super(MEMORY_ERROR_MESSAGES[code]);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

// --- Rules (every one is a pure function, unit tested exhaustively) ---------------------------

/**
 * The ONE place that turns an origin into a review status and a confidence. Only a direct user
 * statement the application verified is confirmed. Nothing else is, and nothing is promoted
 * silently: a later confirm is a user action through the API.
 */
export function provenanceDefaults(origin: MemoryOrigin): {
  readonly reviewStatus: MemoryReviewStatus;
  readonly confidence: MemoryConfidence;
} {
  switch (origin) {
    case "direct_user_statement":
      return { reviewStatus: "confirmed", confidence: "high" };
    case "imported":
      return { reviewStatus: "pending_review", confidence: "medium" };
    case "model_inference":
      return { reviewStatus: "pending_review", confidence: "low" };
  }
}

/**
 * Transitions a user may make through the API. A memory never goes back to `pending_review`.
 * `rejected` to `confirmed` is allowed: the user changed their mind, and it is still a user act.
 */
export const REVIEW_TRANSITIONS: Readonly<
  Record<MemoryReviewStatus, readonly MemoryReviewStatus[]>
> = {
  pending_review: ["confirmed", "rejected"],
  confirmed: ["rejected"],
  rejected: ["confirmed"],
};

export function isAllowedReviewTransition(
  from: MemoryReviewStatus,
  to: MemoryReviewStatus,
): boolean {
  return REVIEW_TRANSITIONS[from].includes(to);
}

/**
 * Review status after a content edit. The user's own edit keeps the status (they are the
 * reviewer). Any other actor changing a confirmed memory sends it back to review, so a model or a
 * job can never alter what the user confirmed.
 */
export function statusAfterEdit(
  current: MemoryReviewStatus,
  actor: MemoryActor,
): MemoryReviewStatus {
  if (actor === "user") return current;
  return current === "confirmed" ? "pending_review" : current;
}

/** `credentials` is denied regardless of the configured list. */
export function isTopicDenied(topic: MemoryTopic, denied: ReadonlySet<MemoryTopic>): boolean {
  return ALWAYS_DENIED_MEMORY_TOPICS.includes(topic) || denied.has(topic);
}

// Control and format characters (bidi controls, zero width, NUL) never belong in a memory.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u;
const WHITESPACE_RUN = /\s+/gu;
const TRAILING_STRIP = new Set("\"'«»„“”‘’.!?…,;:".split(""));
const LEADING_STRIP = new Set("\"'«»„“”‘’".split(""));
/** Work on at most this many UTF-16 units: bounds every scan below, whatever the caller passes. */
const MAX_SCAN_UNITS = 8000;
const MAX_KEY_UNITS = 4000;

/** Length in code points, which is what SQLite's `length()` counts (UTF-16 `.length` would differ for emoji). */
export function memoryTextLength(text: string): number {
  return Array.from(text).length;
}

function isSpace(char: string): boolean {
  return /^\s$/u.test(char);
}

// Manual loops instead of `/[...]+$/`: a trailing-run regex is quadratic on a long run that does
// not end the string (40,000 commas took seconds), these are linear.
function stripEnds(
  text: string,
  leading: ReadonlySet<string>,
  trailing: ReadonlySet<string>,
): string {
  const chars = Array.from(text);
  let start = 0;
  let end = chars.length;
  while (start < end && (isSpace(chars[start] ?? "") || leading.has(chars[start] ?? "")))
    start += 1;
  while (end > start && (isSpace(chars[end - 1] ?? "") || trailing.has(chars[end - 1] ?? "")))
    end -= 1;
  return chars.slice(start, end).join("");
}

/**
 * The text that is stored: NFC, trimmed, whitespace runs collapsed to one space. Returns null for
 * text that is too short or too long (in code points), or that holds control, format, surrogate,
 * private-use characters or NUL (so no invisible text and no bidi trick is stored). This is the
 * ONE place that validates memory text, for the tool and for the API.
 */
export function normalizeMemoryContent(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > MAX_SCAN_UNITS) return null;
  const collapsed = raw.normalize("NFC").replace(WHITESPACE_RUN, " ").trim();
  const length = memoryTextLength(collapsed);
  if (length < MIN_MEMORY_CONTENT_CHARS || length > MAX_MEMORY_CONTENT_CHARS) return null;
  return FORBIDDEN_CHARS.test(collapsed) ? null : collapsed;
}

/**
 * Comparison form: case, quotes and trailing punctuation do not make two memories different. The
 * input is cut to a bound first, so the cost never depends on a hostile length. Lower-casing can
 * lengthen text (`İ` gives two code points), so a key of valid content is at most 2,000 characters.
 */
export function memoryMatchKey(text: string): string {
  const bounded = text.slice(0, MAX_KEY_UNITS).normalize("NFC").replace(WHITESPACE_RUN, " ");
  return stripEnds(bounded, LEADING_STRIP, TRAILING_STRIP).toLowerCase();
}

function userText(message: StoredMessage): string {
  if (message.message.role !== "user") return "";
  return message.message.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
}

// --- The user-statement rule (ADR-0034) --------------------------------------------------------
// Confirmed must mean "the user clearly asked to remember exactly this". So the rule is narrow:
// the message must be short (one or two lines), must BEGIN with an explicit remember cue (after an
// optional "please"), so no negation or quotation can come before it, and the memory must equal
// everything that follows the cue. A plain sentence with no cue is NOT confirmed, it goes to review.
// Confirming less is the safe direction.
export const MAX_CONFIRMABLE_MESSAGE_CHARS = 500;
const MAX_CONFIRMABLE_LINES = 2;
const LINE_BREAKS = new RegExp("\\r\\n|[\\r\\n\\u2028\\u2029]", "u");
const APOSTROPHE = "['’ʼ]";
// The cue must end at a space, a separator or the end of the text. `\b` does not work for
// Cyrillic, and without a boundary "Notebooks" would match the cue "note".
const CUE_BOUNDARY = "(?=\\s|[:,\\-\\u2013\\u2014]|$)";
const REMEMBER_CUE = new RegExp(
  "^(?:(?:please|bitte|\\u043f\\u043e\\u0436\\u0430\\u043b\\u0443\\u0439\\u0441\\u0442\\u0430|\\u0431\\u0443\\u0434\\u044c \\u043b\\u0430\\u0441\\u043a\\u0430)[\\s,]+)?" +
    "(?:remember|keep in mind|don" +
    APOSTROPHE +
    "t forget|note that|merk dir|merke dir|vergiss nicht" +
    "|\\u0437\\u0430\\u043f\\u043e\\u043c\\u043d\\u0438(?:\\u0442\\u0435)?|\\u0437\\u0430\\u043f\\u0438\\u0448\\u0438|\\u043d\\u0435 \\u0437\\u0430\\u0431\\u0443\\u0434\\u044c" +
    "|\\u0437\\u0430\\u043f\\u0430\\u043c" +
    APOSTROPHE +
    "\\u044f\\u0442\\u0430\\u0439(?:\\u0442\\u0435)?|\\u043f\\u0430\\u043c" +
    APOSTROPHE +
    "\\u044f\\u0442\\u0430\\u0439(?:\\u0442\\u0435)?)" +
    CUE_BOUNDARY,
  "iu",
);
const CONNECTOR = /^\s*[:,\-–—]?\s*(?:(?:that|dass|что|що)(?=\s|[:,]))?[\s:,\-–—]*/iu;
// A question is not a statement. Words are lower-case; compared with the first word after the cue.
const QUESTION_WORDS = new Set([
  "what",
  "why",
  "how",
  "when",
  "where",
  "who",
  "which",
  "is",
  "are",
  "do",
  "does",
  "can",
  "wer",
  "wie",
  "was",
  "wann",
  "wo",
  "warum",
  "welche",
  "ist",
  "sind",
  "как",
  "где",
  "когда",
  "почему",
  "кто",
  "какой",
  "як",
  "де",
  "коли",
  "чому",
  "хто",
  "який",
]);
const QUESTION_MARKS = new Set(["?", "？", "؟"]);

/** What follows the remember cue at the very start of the message, or null when there is no cue. */
export function textAfterRememberCue(text: string): string | null {
  const trimmed = text.trim();
  const cue = REMEMBER_CUE.exec(trimmed);
  if (cue === null) return null;
  const afterCue = trimmed.slice(cue[0].length);
  const connector = CONNECTOR.exec(afterCue);
  return afterCue.slice(connector?.[0].length ?? 0);
}

/**
 * True only when `message` is a finished USER message of `conversationId`, is short (at most 500
 * characters and two lines), begins with a remember cue, is not a question, and the memory equals
 * the text after the cue. Everything else is false, so the memory is a model inference that waits
 * for review. Residual risk: a short message the user typed can still be something pasted, and a
 * user who types "remember that <injection>" gets it confirmed (it is still framed as data).
 */
export function quotesUserStatement(
  message: StoredMessage | undefined,
  conversationId: string,
  content: string,
): boolean {
  if (message === undefined) return false;
  if (message.conversationId !== conversationId) return false;
  if (message.message.role !== "user" || message.status !== "complete") return false;
  const text = userText(message).trim();
  if (text.length > MAX_CONFIRMABLE_MESSAGE_CHARS) return false;
  if (text.split(LINE_BREAKS).length > MAX_CONFIRMABLE_LINES) return false;
  if (QUESTION_MARKS.has(text.slice(-1))) return false;
  const rest = textAfterRememberCue(text);
  if (rest === null) return false;
  const needle = memoryMatchKey(content);
  if (memoryTextLength(needle) < MIN_MEMORY_CONTENT_CHARS) return false;
  const first = memoryMatchKey(rest).split(" ")[0] ?? "";
  if (QUESTION_WORDS.has(first)) return false;
  return memoryMatchKey(rest) === needle;
}
