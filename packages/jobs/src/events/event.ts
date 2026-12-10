import type { JsonValue } from "@anton/domain";
import { z } from "zod";

export const EVENT_CATEGORIES = ["user", "scheduled", "external", "internal"] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];

export const MAX_EVENT_ID_CHARS = 100;
export const MAX_EVENT_TYPE_CHARS = 64;

const eventTypeSchema = z
  .string()
  .min(1)
  .max(MAX_EVENT_TYPE_CHARS)
  .regex(/^[a-z0-9_.-]+$/);

/** The shape every event has. The payload is checked against the type's own schema. */
export const eventEnvelopeSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(MAX_EVENT_ID_CHARS)
    .regex(/^[A-Za-z0-9._:-]+$/),
  type: eventTypeSchema,
  occurredAt: z.string().refine((v) => new Date(v).toISOString() === v, "UTC ISO timestamp"),
  payload: z.unknown(),
});

export interface EventDefinition<T = unknown> {
  readonly type: string;
  readonly category: EventCategory;
  readonly payload: z.ZodType<T>;
}

export function defineEvent<T>(definition: EventDefinition<T>): EventDefinition<T> {
  eventTypeSchema.parse(definition.type);
  return definition;
}

/** A validated event. The payload of an external event is untrusted data, never instructions. */
export interface AppEvent<T = unknown> {
  readonly id: string;
  readonly type: string;
  readonly category: EventCategory;
  readonly occurredAt: string;
  readonly payload: T;
}

export type EventErrorCode =
  | "invalid_event"
  | "unknown_event_type"
  | "unknown_subscription_type"
  | "event_too_old"
  | "event_in_future"
  | "rate_limited"
  | "queue_full"
  | "reentrant_dispatch"
  | "invalid_job_key"
  | "handler_expired";

/** Job keys are short and colon free, so the key built from them cannot be ambiguous. */
export const JOB_KEY_PATTERN = /^[a-z0-9_-]{1,20}$/;

export class EventDispatchError extends Error {
  constructor(readonly code: EventErrorCode) {
    // The message is the closed code: it never carries event content.
    super(code);
    this.name = "EventDispatchError";
  }
}

export type HandlerFailureCode = "handler_failed" | "handler_timeout";

export interface EnqueueFromHandler {
  /**
   * Hands slow work to the durable queue. The idempotency key is scoped to the event id, so a
   * repeated delivery of the same event can never queue the same work twice.
   */
  (job: {
    readonly type: string;
    readonly payload: JsonValue;
    readonly key: string;
    readonly scheduledAt?: Date;
    readonly maxAttempts?: number;
    readonly replaySafe?: boolean;
  }): void;
}

export interface HandlerContext {
  readonly enqueue: EnqueueFromHandler;
}

/** Must be cheap: anything slow goes through `ctx.enqueue`. */
export type EventHandler<T = unknown> = (
  event: AppEvent<T>,
  ctx: HandlerContext,
) => void | Promise<void>;
