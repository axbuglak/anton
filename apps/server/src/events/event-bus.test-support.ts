import type {
  AntonEvent,
  AntonEventInput,
  Clock,
  EventListener,
  EventStreamCloseReason,
} from "@anton/domain";

// Test-only helpers shared by the event bus tests. They import no test runner.

export const CONVERSATION_ID = "conv_01ABC";

export class ManualClock implements Clock {
  private currentMs: number;

  constructor(startIso = "2026-01-02T03:04:05.000Z") {
    this.currentMs = Date.parse(startIso);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }
}

export function startedInput(runId: string, conversationId = CONVERSATION_ID): AntonEventInput {
  return {
    type: "run.started",
    version: 1,
    runId,
    conversationId,
    payload: { userMessageId: "msg_01USER" },
  };
}

export function deltaInput(
  runId: string,
  text = "x",
  conversationId = CONVERSATION_ID,
): AntonEventInput {
  return {
    type: "assistant.delta",
    version: 1,
    runId,
    conversationId,
    payload: { messageId: "msg_01ASSISTANT", text },
  };
}

export function completedInput(runId: string, conversationId = CONVERSATION_ID): AntonEventInput {
  return {
    type: "run.completed",
    version: 1,
    runId,
    conversationId,
    payload: {
      messageId: "msg_01ASSISTANT",
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 1 },
    },
  };
}

export interface RecordingListener extends EventListener {
  readonly events: AntonEvent[];
  readonly closes: EventStreamCloseReason[];
  readonly seqs: () => number[];
}

export function recordingListener(onEvent?: (event: AntonEvent) => void): RecordingListener {
  const events: AntonEvent[] = [];
  const closes: EventStreamCloseReason[] = [];
  return {
    events,
    closes,
    seqs: () => events.map((event) => event.seq),
    onEvent(event) {
      events.push(event);
      onEvent?.(event);
    },
    onClose(reason) {
      closes.push(reason);
    },
  };
}
