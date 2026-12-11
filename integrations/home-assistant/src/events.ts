import { createHash } from "node:crypto";
import { z } from "zod";
import { ENTITY_ID_PATTERN } from "./config.js";
import type { NotifyRule } from "./config.js";
import type { HaStateChange } from "./client.js";

export const STATE_CHANGED_EVENT_TYPE = "homeassistant.state_changed";
export const MAX_EVENTS_PER_ENTITY_PER_MINUTE = 30;
const WINDOW_MS = 60_000;
const MAX_TRACKED_ENTITIES = 500;

/** The external event for one state change: the entity and the states, never an attribute. */
export const stateChangedPayloadSchema = z.strictObject({
  entityId: z.string().regex(ENTITY_ID_PATTERN),
  state: z.string().max(64),
  previousState: z.string().max(64).nullable(),
});
export type StateChangedPayload = z.output<typeof stateChangedPayloadSchema>;

export interface StateChangedEvent {
  readonly id: string;
  readonly type: typeof STATE_CHANGED_EVENT_TYPE;
  readonly occurredAt: string;
  readonly payload: StateChangedPayload;
}

/**
 * A deterministic id from the entity, Home Assistant's own `last_updated` and the context id, so a
 * redelivery after a reconnect is the same event and the dispatcher drops it (ADR-0052).
 */
export function eventIdOf(change: HaStateChange): string {
  const digest = createHash("sha256")
    .update(
      [change.entityId, change.lastUpdated, change.contextId, change.newState ?? ""].join("\u0000"),
    )
    .digest("hex");
  return `ha.${digest.slice(0, 40)}`;
}

/**
 * Null when the change has no usable new state (an entity that was removed), or when Home
 * Assistant gave neither `last_updated` nor a context id: without one of them the id could not
 * tell two changes apart, and a wrongly deduplicated change is worse than a missing one.
 */
export function toStateChangedEvent(change: HaStateChange): StateChangedEvent | null {
  if (change.newState === null) return null;
  if (change.lastUpdated === "" && change.contextId === "") return null;
  return {
    id: eventIdOf(change),
    type: STATE_CHANGED_EVENT_TYPE,
    occurredAt: change.occurredAt,
    payload: {
      entityId: change.entityId,
      state: change.newState,
      previousState: change.oldState,
    },
  };
}

/** Per-entity sliding window, so one chatty sensor cannot flood the dispatcher. */
export function createEntityRateLimiter(now: () => number, max = MAX_EVENTS_PER_ENTITY_PER_MINUTE) {
  const windows = new Map<string, number[]>();
  return {
    allow(entityId: string): boolean {
      const time = now();
      const recent = (windows.get(entityId) ?? []).filter((at) => time - at < WINDOW_MS);
      if (recent.length >= max) {
        windows.set(entityId, recent);
        return false;
      }
      recent.push(time);
      windows.delete(entityId);
      windows.set(entityId, recent);
      // Bounded: the oldest tracked entity goes first.
      if (windows.size > MAX_TRACKED_ENTITIES) {
        const oldest = windows.keys().next();
        if (oldest.done !== true) windows.delete(oldest.value);
      }
      return true;
    },
  };
}

function numeric(state: string): number | undefined {
  // Plain decimals only: no hex, no exponent, no Infinity.
  if (!/^-?\d{1,15}(\.\d{1,15})?$/.test(state.trim())) return undefined;
  const value = Number(state);
  return Number.isFinite(value) ? value : undefined;
}

function holds(rule: NotifyRule, state: string): boolean {
  if (rule.becomes !== undefined) return state === rule.becomes;
  const value = numeric(state);
  if (value === undefined) return false;
  if (rule.above !== undefined) return value > rule.above;
  return rule.below !== undefined && value < rule.below;
}

/**
 * Whether a rule fires for this change: the condition holds now and did NOT hold before, so a
 * sensor that stays above a limit notifies once, not on every update. Pure and side-effect free.
 */
export function ruleFires(rule: NotifyRule, payload: StateChangedPayload): boolean {
  if (rule.entityId !== payload.entityId) return false;
  if (!holds(rule, payload.state)) return false;
  return payload.previousState === null || !holds(rule, payload.previousState);
}
