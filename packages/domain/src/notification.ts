/**
 * Notifications (P7-05, ADR-0054). Pure vocabulary and text rules: no storage, no I/O.
 *
 * A notification tells the user one short thing and points at the place where the detail lives
 * (the link). It never carries message text, tool arguments, results, paths or payloads: callers
 * pass ids and labels only, and every text is cleaned and capped here as a second line of defence.
 */

export const NOTIFICATION_KINDS = [
  "reminder",
  "approval_needed",
  "job_failed",
  "integration_error",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const MAX_NOTIFICATION_TITLE_CHARS = 80;
export const MAX_NOTIFICATION_BODY_CHARS = 200;
export const MAX_NOTIFICATION_LINK_CHARS = 200;

export interface Notification {
  /** `ntf_` plus a ULID. */
  readonly id: string;
  /** Monotonic insertion order: the list cursor. Never shown to a client as an identity. */
  readonly seq: number;
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body: string;
  /** An in-app path such as `/approvals`, or null. Never an absolute URL. */
  readonly link: string | null;
  /** How many identical notifications this one stands for (collapse). At least 1. */
  readonly occurrences: number;
  /** UTC ISO strings. `updatedAt` moves when an identical notification collapses into this one. */
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly readAt: string | null;
}

export type NotificationErrorCode = "storage_failed" | "invalid_quiet_hours";

/** Fixed texts: an error never quotes a stored value or an input. */
const FIXED_MESSAGES: Record<NotificationErrorCode, string> = {
  storage_failed: "The notification could not be stored.",
  invalid_quiet_hours: "The quiet hours setting is not valid.",
};

export class NotificationError extends Error {
  readonly code: NotificationErrorCode;

  constructor(code: NotificationErrorCode) {
    super(FIXED_MESSAGES[code]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

// Control characters and the invisible or direction-changing code points that can disguise text.
const CLEANED_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
const ELLIPSIS = "…";
const WHITESPACE_RUN = /\s+/g;

function isControlOrBidi(codePoint: number): boolean {
  return CLEANED_CODE_POINT_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
}

/**
 * One line of plain text: invisible and control characters become spaces, whitespace collapses,
 * and the result is cut to `maxChars` code points (with an ellipsis). Empty in, empty out.
 */
export function cleanNotificationText(text: string, maxChars: number): string {
  const cleaned = Array.from(text, (char) =>
    isControlOrBidi(char.codePointAt(0) ?? 0) ? " " : char,
  )
    .join("")
    .replace(WHITESPACE_RUN, " ")
    .trim();
  const points = Array.from(cleaned);
  if (points.length <= maxChars) return cleaned;
  return `${points
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}${ELLIPSIS}`;
}

// A path made of a few safe characters. No query, no fragment, no scheme, no host.
const LINK_ALLOWED = /^\/[A-Za-z0-9._~/-]*$/;

/** Returns the link when it is an in-app path, else null. `//host` and `..` are refused. */
export function cleanNotificationLink(link: string | null | undefined): string | null {
  if (link === null || link === undefined) return null;
  if (link.length > MAX_NOTIFICATION_LINK_CHARS) return null;
  if (!LINK_ALLOWED.test(link) || link.includes("//") || link.includes("..")) return null;
  return link;
}

const SAFE_LABEL = /^[A-Za-z0-9_.:-]{1,64}$/;
const UNKNOWN_LABEL = "unknown";

/** A tool id, job type or integration name: kept only when it has the shape of one. */
export function safeNotificationLabel(label: string): string {
  return SAFE_LABEL.test(label) ? label : UNKNOWN_LABEL;
}
