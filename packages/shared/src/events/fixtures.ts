import type { AntonEvent, AntonEventInput } from "@anton/domain";

// Test-only builders. Not exported from the package.
const ENVELOPE = {
  version: 1,
  runId: "run_01ABC",
  conversationId: "conv_01ABC",
  seq: 1,
  timestamp: "2026-01-02T03:04:05.678Z",
} as const;

export const VALID_EVENTS: readonly AntonEvent[] = [
  { ...ENVELOPE, type: "run.started", payload: { userMessageId: "msg_01ABC" } },
  { ...ENVELOPE, type: "assistant.delta", payload: { messageId: "msg_01DEF", text: "Hel" } },
  { ...ENVELOPE, type: "assistant.message", payload: { messageId: "msg_01DEF", text: "Hello" } },
  {
    ...ENVELOPE,
    type: "tool.requested",
    payload: { messageId: "msg_01DEF", callOrdinal: 1, toolId: "echo" },
  },
  { ...ENVELOPE, type: "tool.started", payload: { callOrdinal: 1, toolId: "echo" } },
  {
    ...ENVELOPE,
    type: "tool.completed",
    payload: {
      callOrdinal: 1,
      toolId: "echo",
      executionId: "exec_01ABC",
      durationMs: 12,
      outcome: { status: "succeeded", resultChars: 5, truncated: false },
    },
  },
  {
    ...ENVELOPE,
    type: "approval.required",
    payload: {
      approvalId: "apr_01ABC",
      callOrdinal: 1,
      toolId: "obsidian.create",
      risk: "medium",
      summary: 'Create note (obsidian.create, medium risk); Folder: "Anton/Inbox"',
      expiresAt: "2026-01-02T03:14:05.678Z",
    },
  },
  {
    ...ENVELOPE,
    type: "approval.decided",
    payload: { approvalId: "apr_01ABC", status: "approved" },
  },
  {
    ...ENVELOPE,
    type: "run.completed",
    payload: {
      messageId: "msg_01DEF",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 5, costUsd: 0.01 },
    },
  },
  {
    ...ENVELOPE,
    type: "run.failed",
    payload: {
      messageId: null,
      error: { code: "timeout", message: "Too slow.", retryable: true },
    },
  },
  { ...ENVELOPE, type: "run.cancelled", payload: { messageId: "msg_01DEF" } },
];

export function withoutAssigned(event: AntonEvent): AntonEventInput {
  const input: Record<string, unknown> = { ...event };
  delete input["seq"];
  delete input["timestamp"];
  return input as AntonEventInput;
}

export function eventOfType(type: AntonEvent["type"]): AntonEvent {
  const found = VALID_EVENTS.find((event) => event.type === type);
  if (found === undefined) throw new Error(`no fixture for ${type}`);
  return found;
}
