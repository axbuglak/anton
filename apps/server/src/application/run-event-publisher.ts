import type {
  AntonEventInput,
  ApprovalDecidedEvent,
  ApprovalRequiredEvent,
  EventBus,
  RunError,
  RunUsage,
  ToolCompletedEvent,
  ToolRequestedEvent,
  ToolStartedEvent,
} from "@anton/domain";
import { MAX_DELTA_TEXT_LENGTH } from "@anton/shared";
import { splitText } from "./split-text.js";

export interface RunPublisherIds {
  readonly runId: string;
  readonly conversationId: string;
}

/**
 * Every method throws `EventBusError` when the bus refuses the event. Message ids are explicit
 * because a run writes several assistant messages (one per model call) and the publisher is
 * built once per run.
 */
export interface RunPublisher {
  started(userMessageId: string): void;
  /**
   * Splits at MAX_DELTA_TEXT_LENGTH (via `splitText`) and skips empty text. `onPublished` gets each
   * piece right after the bus accepted it, so a caller keeps exactly what clients saw even when a
   * later piece is refused.
   */
  delta(messageId: string, text: string, onPublished?: (piece: string) => void): void;
  assistantMessage(messageId: string, text: string): void;
  toolRequested(payload: ToolRequestedEvent["payload"]): void;
  toolStarted(payload: ToolStartedEvent["payload"]): void;
  toolCompleted(payload: ToolCompletedEvent["payload"]): void;
  approvalRequired(payload: ApprovalRequiredEvent["payload"]): void;
  approvalDecided(payload: ApprovalDecidedEvent["payload"]): void;
  completed(messageId: string, finishReason: "stop" | "length", usage: RunUsage): void;
  failed(messageId: string | null, error: RunError): void;
  cancelled(messageId: string | null): void;
}

/** Builds the events of one run, so the use case never assembles envelopes by hand. */
export function createRunPublisher(bus: EventBus, ids: RunPublisherIds): RunPublisher {
  const { runId, conversationId } = ids;
  const envelope = { version: 1, runId, conversationId } as const;

  const publish = (event: AntonEventInput): void => {
    bus.publish(event);
  };

  return {
    started: (userMessageId) => {
      publish({ ...envelope, type: "run.started", payload: { userMessageId } });
    },
    delta: (messageId, text, onPublished) => {
      for (const piece of splitText(text, MAX_DELTA_TEXT_LENGTH)) {
        publish({ ...envelope, type: "assistant.delta", payload: { messageId, text: piece } });
        onPublished?.(piece);
      }
    },
    assistantMessage: (messageId, text) => {
      publish({ ...envelope, type: "assistant.message", payload: { messageId, text } });
    },
    toolRequested: (payload) => {
      publish({ ...envelope, type: "tool.requested", payload });
    },
    toolStarted: (payload) => {
      publish({ ...envelope, type: "tool.started", payload });
    },
    toolCompleted: (payload) => {
      publish({ ...envelope, type: "tool.completed", payload });
    },
    approvalRequired: (payload) => {
      publish({ ...envelope, type: "approval.required", payload });
    },
    approvalDecided: (payload) => {
      publish({ ...envelope, type: "approval.decided", payload });
    },
    completed: (messageId, finishReason, usage) => {
      publish({
        ...envelope,
        type: "run.completed",
        payload: { messageId, finishReason, usage },
      });
    },
    failed: (messageId, error) => {
      publish({ ...envelope, type: "run.failed", payload: { messageId, error } });
    },
    cancelled: (messageId) => {
      publish({ ...envelope, type: "run.cancelled", payload: { messageId } });
    },
  };
}
