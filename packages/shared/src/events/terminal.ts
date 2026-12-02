import type {
  AntonEvent,
  RunCancelledEvent,
  RunCompletedEvent,
  RunFailedEvent,
  TerminalEventType,
} from "@anton/domain";

export const TERMINAL_EVENT_TYPES = [
  "run.completed",
  "run.failed",
  "run.cancelled",
] as const satisfies readonly TerminalEventType[];

export function isTerminalEvent(
  event: AntonEvent,
): event is RunCompletedEvent | RunFailedEvent | RunCancelledEvent {
  return (TERMINAL_EVENT_TYPES as readonly string[]).includes(event.type);
}
