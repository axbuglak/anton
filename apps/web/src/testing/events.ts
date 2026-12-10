import type {
  ApprovalDecidedEvent,
  ApprovalRequiredEvent,
  AssistantDeltaEvent,
  AssistantMessageEvent,
  RunCancelledEvent,
  RunCompletedEvent,
  RunError,
  RunFailedEvent,
  RunStartedEvent,
  ToolCompletedEvent,
  ToolRequestedEvent,
  ToolStartedEvent,
} from "@anton/shared";

// Builders for valid events. `seq` increments per call unless given, so a script reads in order.
// Reset with `resetEventSeq()` between tests that assert exact `seq` values.

export const TEST_RUN_ID = "run_TEST1";
export const TEST_CONVERSATION_ID = "conv_TEST1";
export const TEST_USER_MESSAGE_ID = "msg_USER1";
export const TEST_ASSISTANT_MESSAGE_ID = "msg_ASSIST1";
/** The assistant message of the second model round in a run that called a tool. */
export const TEST_SECOND_ASSISTANT_MESSAGE_ID = "msg_ASSIST2";

const BASE_TIME_MS = Date.parse("2026-01-02T03:04:05.000Z");

let nextSeq = 1;

export function resetEventSeq(): void {
  nextSeq = 1;
}

interface Envelope {
  readonly version: 1;
  readonly runId: string;
  readonly conversationId: string;
  readonly seq: number;
  readonly timestamp: string;
}

interface EnvelopeOverrides {
  readonly runId?: string;
  readonly conversationId?: string;
  readonly seq?: number;
}

function envelope(overrides: EnvelopeOverrides): Envelope {
  const seq = overrides.seq ?? nextSeq;
  nextSeq = seq + 1;
  return {
    version: 1,
    runId: overrides.runId ?? TEST_RUN_ID,
    conversationId: overrides.conversationId ?? TEST_CONVERSATION_ID,
    seq,
    timestamp: new Date(BASE_TIME_MS + seq).toISOString(),
  };
}

export function runStarted(
  overrides: EnvelopeOverrides & { readonly userMessageId?: string } = {},
): RunStartedEvent {
  return {
    ...envelope(overrides),
    type: "run.started",
    payload: { userMessageId: overrides.userMessageId ?? TEST_USER_MESSAGE_ID },
  };
}

export function delta(
  text = "Hello",
  overrides: EnvelopeOverrides & { readonly messageId?: string } = {},
): AssistantDeltaEvent {
  return {
    ...envelope(overrides),
    type: "assistant.delta",
    payload: { messageId: overrides.messageId ?? TEST_ASSISTANT_MESSAGE_ID, text },
  };
}

export function assistantMessage(
  text = "Hello",
  overrides: EnvelopeOverrides & { readonly messageId?: string } = {},
): AssistantMessageEvent {
  return {
    ...envelope(overrides),
    type: "assistant.message",
    payload: { messageId: overrides.messageId ?? TEST_ASSISTANT_MESSAGE_ID, text },
  };
}

export function toolRequested(
  overrides: EnvelopeOverrides & {
    readonly messageId?: string;
    readonly callOrdinal?: number;
    readonly toolId?: string | null;
  } = {},
): ToolRequestedEvent {
  return {
    ...envelope(overrides),
    type: "tool.requested",
    payload: {
      messageId: overrides.messageId ?? TEST_ASSISTANT_MESSAGE_ID,
      callOrdinal: overrides.callOrdinal ?? 1,
      toolId: overrides.toolId === undefined ? "echo" : overrides.toolId,
    },
  };
}

export function toolStarted(
  overrides: EnvelopeOverrides & {
    readonly callOrdinal?: number;
    readonly toolId?: string | null;
  } = {},
): ToolStartedEvent {
  return {
    ...envelope(overrides),
    type: "tool.started",
    payload: {
      callOrdinal: overrides.callOrdinal ?? 1,
      toolId: overrides.toolId === undefined ? "echo" : overrides.toolId,
    },
  };
}

export function toolCompleted(
  overrides: EnvelopeOverrides & {
    readonly callOrdinal?: number;
    readonly toolId?: string | null;
    readonly outcome?: ToolCompletedEvent["payload"]["outcome"];
    readonly durationMs?: number;
  } = {},
): ToolCompletedEvent {
  return {
    ...envelope(overrides),
    type: "tool.completed",
    payload: {
      callOrdinal: overrides.callOrdinal ?? 1,
      toolId: overrides.toolId === undefined ? "echo" : overrides.toolId,
      executionId: "exec_TEST1",
      durationMs: overrides.durationMs ?? 5,
      outcome: overrides.outcome ?? { status: "succeeded", resultChars: 5, truncated: false },
    },
  };
}

export function runCompleted(
  overrides: EnvelopeOverrides & {
    readonly messageId?: string;
    readonly finishReason?: "stop" | "length";
  } = {},
): RunCompletedEvent {
  return {
    ...envelope(overrides),
    type: "run.completed",
    payload: {
      messageId: overrides.messageId ?? TEST_ASSISTANT_MESSAGE_ID,
      finishReason: overrides.finishReason ?? "stop",
      usage: { inputTokens: 1, outputTokens: 1 },
    },
  };
}

const DEFAULT_RUN_ERROR: RunError = {
  code: "unavailable",
  message: "The model service is not available right now.",
  retryable: true,
};

export function runFailed(
  overrides: EnvelopeOverrides & {
    readonly messageId?: string | null;
    readonly error?: RunError;
  } = {},
): RunFailedEvent {
  return {
    ...envelope(overrides),
    type: "run.failed",
    payload: {
      messageId:
        overrides.messageId === undefined ? TEST_ASSISTANT_MESSAGE_ID : overrides.messageId,
      error: overrides.error ?? DEFAULT_RUN_ERROR,
    },
  };
}

export function runCancelled(
  overrides: EnvelopeOverrides & { readonly messageId?: string | null } = {},
): RunCancelledEvent {
  return {
    ...envelope(overrides),
    type: "run.cancelled",
    payload: {
      messageId:
        overrides.messageId === undefined ? TEST_ASSISTANT_MESSAGE_ID : overrides.messageId,
    },
  };
}

export function approvalRequired(
  overrides: EnvelopeOverrides & { readonly callOrdinal?: number } = {},
): ApprovalRequiredEvent {
  return {
    ...envelope(overrides),
    type: "approval.required",
    payload: {
      approvalId: "apr_TEST1",
      callOrdinal: overrides.callOrdinal ?? 1,
      toolId: "obsidian.create",
      risk: "medium",
      summary: "Create note (obsidian.create, medium risk)",
      expiresAt: "2026-01-02T03:14:05.000Z",
    },
  };
}

export function approvalDecided(
  overrides: EnvelopeOverrides & {
    readonly status?: "approved" | "rejected" | "expired" | "revoked";
  } = {},
): ApprovalDecidedEvent {
  return {
    ...envelope(overrides),
    type: "approval.decided",
    payload: { approvalId: "apr_TEST1", status: overrides.status ?? "approved" },
  };
}
