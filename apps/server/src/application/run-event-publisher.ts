import type { AntonEventInput, EventBus, RunError, RunUsage } from "@anton/domain";
import { MAX_DELTA_TEXT_LENGTH } from "@anton/shared";
import { splitText } from "./split-text.js";

export interface RunPublisherIds {
  readonly runId: string;
  readonly conversationId: string;
  readonly assistantMessageId: string;
}

/** Every method throws `EventBusError` when the bus refuses the event. */
export interface RunPublisher {
  started(userMessageId: string): void;
  /**
   * Splits at MAX_DELTA_TEXT_LENGTH (via `splitText`) and skips empty text. `onPublished` gets each
   * piece right after the bus accepted it, so a caller keeps exactly what clients saw even when a
   * later piece is refused.
   */
  delta(text: string, onPublished?: (piece: string) => void): void;
  assistantMessage(text: string): void;
  completed(finishReason: "stop" | "length", usage: RunUsage): void;
  failed(error: RunError): void;
  cancelled(): void;
}

/** Builds the events of one run, so the use case never assembles envelopes by hand. */
export function createRunPublisher(bus: EventBus, ids: RunPublisherIds): RunPublisher {
  const { runId, conversationId, assistantMessageId: messageId } = ids;
  const envelope = { version: 1, runId, conversationId } as const;

  const publish = (event: AntonEventInput): void => {
    bus.publish(event);
  };

  return {
    started: (userMessageId) => {
      publish({ ...envelope, type: "run.started", payload: { userMessageId } });
    },
    delta: (text, onPublished) => {
      for (const piece of splitText(text, MAX_DELTA_TEXT_LENGTH)) {
        publish({ ...envelope, type: "assistant.delta", payload: { messageId, text: piece } });
        onPublished?.(piece);
      }
    },
    assistantMessage: (text) => {
      publish({ ...envelope, type: "assistant.message", payload: { messageId, text } });
    },
    completed: (finishReason, usage) => {
      publish({
        ...envelope,
        type: "run.completed",
        payload: { messageId, finishReason, usage },
      });
    },
    failed: (error) => {
      publish({ ...envelope, type: "run.failed", payload: { messageId, error } });
    },
    cancelled: () => {
      publish({ ...envelope, type: "run.cancelled", payload: { messageId } });
    },
  };
}
