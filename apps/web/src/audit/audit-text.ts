import type { AuditEventDto } from "@anton/shared";
import { DISPLAY_LIMITS, displayText, formatTimestamp } from "../memory/display-text.js";

// Everything on this page is an id, a hash, a status or a reason code, not free text. It is still
// passed through `displayText` and shown as a React text child, never as HTML or Markdown.

const SHORT_HASH_CHARS = 12;
const MAX_FIELD = 120;

/** Metadata keys whose value says what happened (a status or a reason), in display order. */
const OUTCOME_KEYS = [
  "status",
  "decision",
  "reason",
  "rejectionReason",
  "failureCode",
  "code",
] as const;

export function safe(value: string): string {
  return displayText(value, MAX_FIELD);
}

export function whenText(event: AuditEventDto): string {
  return formatTimestamp(event.occurredAt);
}

export function resourceText(event: AuditEventDto): string {
  return safe(`${event.resourceType} ${event.resourceId}`);
}

/** "approved", "require_approval: medium_risk_needs_approval", or an empty string. */
export function outcomeText(event: AuditEventDto): string {
  const parts: string[] = [];
  for (const key of OUTCOME_KEYS) {
    const value = event.metadata[key];
    if (typeof value === "string") parts.push(value);
  }
  return safe(parts.join(": "));
}

/** Only ids and short hashes, no other metadata value. */
export function idsText(event: AuditEventDto): string {
  const parts: string[] = [];
  const toolId = event.metadata["toolId"];
  if (typeof toolId === "string") parts.push(toolId);
  const hash = event.metadata["argumentsHash"];
  if (typeof hash === "string") parts.push(`hash ${hash.slice(0, SHORT_HASH_CHARS)}`);
  return safe(parts.join(" "));
}

export const AUDIT_DISPLAY_LIMIT = DISPLAY_LIMITS.path;
