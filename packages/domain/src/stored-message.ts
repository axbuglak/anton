import type { JsonObject } from "./json.js";
import type { Message } from "./messages.js";
import { RepositoryError } from "./repository-errors.js";

export const MESSAGE_STATUSES = ["streaming", "complete", "failed", "cancelled"] as const;

export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** A persisted `Message`. Order within a conversation is `sequence`, never `createdAt`. */
export interface StoredMessage {
  readonly id: string;
  readonly conversationId: string;
  /** 1-based, gap-free per conversation as assigned by the repository. */
  readonly sequence: number;
  readonly message: Message;
  readonly status: MessageStatus;
  readonly providerMetadata: JsonObject | null;
  /** UTC ISO string. */
  readonly createdAt: string;
}

export interface NewMessage {
  readonly conversationId: string;
  readonly message: Message;
  readonly status: MessageStatus;
  readonly providerMetadata?: JsonObject;
}

/** A compare-and-set on status: applied only if the stored status equals `expected`. */
export interface StatusChange {
  readonly expected: MessageStatus;
  readonly next: MessageStatus;
  /** Replaces the content on finalize. Must keep the stored role. */
  readonly message?: Message;
  /** `undefined` keeps the stored value, `null` clears it. */
  readonly providerMetadata?: JsonObject | null;
}

export type StatusTransitionResult =
  | { readonly outcome: "updated"; readonly message: StoredMessage }
  | { readonly outcome: "stale"; readonly actualStatus: MessageStatus };

// Counted in characters of the JSON text, which is cheap and bounds the row size.
export const MAX_MESSAGE_JSON_LENGTH = 1_000_000;
export const MAX_METADATA_JSON_LENGTH = 100_000;
// Tool arguments from providers are already capped at 32 levels, so 64 leaves room
// for the message envelope. SQLite's json_valid and JSON.parse both fail far deeper.
export const MAX_JSON_DEPTH = 64;

export type SerializedKind = "message" | "metadata";

const MAX_JSON_LENGTH: Record<SerializedKind, number> = {
  message: MAX_MESSAGE_JSON_LENGTH,
  metadata: MAX_METADATA_JSON_LENGTH,
};

export function isMessageStatus(value: unknown): value is MessageStatus {
  return MESSAGE_STATUSES.includes(value as MessageStatus);
}

/** The shared first check of `append` and `transitionStatus`: a cast value must not reach storage. */
export function assertMessageStatus(value: unknown): void {
  if (!isMessageStatus(value)) {
    throw new RepositoryError("invalid_status");
  }
}

/**
 * Serializes once and returns the text that is stored, so the size and depth
 * that were checked are the size and depth that are written (a `toJSON` that
 * answers differently on a second call cannot get around the limits).
 * Any failure of `JSON.stringify` (cycle, BigInt, throwing `toJSON`) becomes
 * `invalid_message`, and stack or string overflow becomes `message_too_large`.
 * The original error can quote content, so it is dropped.
 */
export function serializeBounded(value: unknown, kind: SerializedKind): string {
  const text = stringifyOrThrow(value);
  if (!isWithinJsonBounds(text, kind)) {
    throw new RepositoryError("message_too_large");
  }
  return text;
}

/** Also used on read, to refuse a stored text before parsing it. Length first: it is the cheap check. */
export function isWithinJsonBounds(text: string, kind: SerializedKind): boolean {
  return text.length <= MAX_JSON_LENGTH[kind] && jsonDepth(text) <= MAX_JSON_DEPTH;
}

/** A replacement may be a cast value, so the role is read without assuming an object. */
export function assertRoleUnchanged(storedRole: string, replacement: Message, id: string): void {
  const role = (replacement as Partial<Message> | null)?.role;
  if (role !== storedRole) {
    throw new RepositoryError("role_changed", id);
  }
}

function stringifyOrThrow(value: unknown): string {
  const text = tryStringify(value);
  // `undefined` and functions do not serialize at all.
  if (text === undefined) {
    throw new RepositoryError("invalid_message");
  }
  return text;
}

function tryStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch (error) {
    // A RangeError is V8 running out of stack or string length: the value is too big, not malformed.
    throw new RepositoryError(
      error instanceof RangeError ? "message_too_large" : "invalid_message",
    );
  }
}

// Scans the text, not the object: it is iterative (no recursion to overflow)
// and measures exactly what is stored. Brackets inside strings do not count.
function jsonDepth(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === "{" || character === "[") {
      depth += 1;
      deepest = Math.max(deepest, depth);
    } else if (character === "}" || character === "]") {
      depth -= 1;
    }
  }
  return deepest;
}

// Only a streaming message can still change. Staying in the same status is not
// a transition, so it is refused too.
export function isAllowedTransition(from: MessageStatus, to: MessageStatus): boolean {
  return from === "streaming" && to !== "streaming";
}

/** A disallowed transition is a programming error, not a runtime race. */
export function assertAllowedTransition(change: Pick<StatusChange, "expected" | "next">): void {
  if (!isAllowedTransition(change.expected, change.next)) {
    throw new RepositoryError("invalid_status_transition");
  }
}
