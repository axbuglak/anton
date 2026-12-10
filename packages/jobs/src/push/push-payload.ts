import { NOTIFICATION_KINDS, type NotificationKind } from "@anton/domain";

export const PUSH_JOB_TYPE = "push.deliver";

/**
 * The whole push payload (ADR-0055): a closed kind, the opaque notification id, and a fixed
 * phrase per kind. The builder takes ONLY (kind, id). It has no parameter a notification title,
 * body, tool argument, run text or job payload could travel in, so a private value cannot reach a
 * push service: a type error stops a caller, and the closed table stops a bad runtime value.
 */
export interface PushPayload {
  readonly kind: NotificationKind;
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

export const PUSH_PHRASES: Readonly<
  Record<NotificationKind, { readonly title: string; readonly body: string }>
> = {
  reminder: { title: "Reminder", body: "A reminder fired. Open Anton to see it." },
  approval_needed: {
    title: "Approval needed",
    body: "An action is waiting for your decision. Open Anton to review it.",
  },
  job_failed: {
    title: "A background job failed",
    body: "Open Anton for details.",
  },
  integration_error: {
    title: "An integration has a problem",
    body: "Open Anton for details.",
  },
};

const NOTIFICATION_ID_PATTERN = /^ntf_[A-Za-z0-9]{1,64}$/;

export class PushPayloadError extends Error {
  constructor(readonly code: "unknown_kind" | "invalid_id") {
    super("Invalid push payload input");
    this.name = "PushPayloadError";
  }
}

export function buildPushPayload(kind: NotificationKind, id: string): PushPayload {
  if (!NOTIFICATION_KINDS.includes(kind)) throw new PushPayloadError("unknown_kind");
  if (typeof id !== "string" || !NOTIFICATION_ID_PATTERN.test(id)) {
    throw new PushPayloadError("invalid_id");
  }
  const phrase = PUSH_PHRASES[kind];
  return { kind, id, title: phrase.title, body: phrase.body };
}

/** Fixed key order, nothing else: this exact text is what gets encrypted. */
export function serializePushPayload(payload: PushPayload): string {
  return JSON.stringify({
    kind: payload.kind,
    id: payload.id,
    title: payload.title,
    body: payload.body,
  });
}
