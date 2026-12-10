import type {
  AntonEvent,
  EventBus,
  EventListener,
  EventStreamCloseReason,
  SubscribeOptions,
  SubscribeResult,
} from "@anton/domain";
import type { IntervalScheduler } from "./interval-scheduler.js";

// Test-only helpers for the SSE tests. Not imported by production code.

export function makeEvent(seq: number, type: AntonEvent["type"] = "assistant.delta"): AntonEvent {
  const envelope = {
    version: 1,
    runId: "run_1",
    conversationId: "conv_1",
    seq,
    timestamp: "2026-01-02T03:04:05.678Z",
  } as const;
  switch (type) {
    case "run.started":
      return { ...envelope, type, payload: { userMessageId: "msg_u" } };
    case "assistant.message":
      return { ...envelope, type, payload: { messageId: "msg_1", text: `full ${String(seq)}` } };
    case "run.completed":
      return {
        ...envelope,
        type,
        payload: {
          messageId: "msg_1",
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      };
    case "run.failed":
      return {
        ...envelope,
        type,
        payload: {
          messageId: null,
          error: { code: "internal", message: "Failed.", retryable: false },
        },
      };
    case "run.cancelled":
      return { ...envelope, type, payload: { messageId: null } };
    case "assistant.delta":
      return { ...envelope, type, payload: { messageId: "msg_1", text: `delta ${String(seq)}` } };
    case "tool.requested":
      return { ...envelope, type, payload: { messageId: "msg_1", callOrdinal: 1, toolId: "echo" } };
    case "tool.started":
      return { ...envelope, type, payload: { callOrdinal: 1, toolId: "echo" } };
    case "tool.completed":
      return {
        ...envelope,
        type,
        payload: {
          callOrdinal: 1,
          toolId: "echo",
          executionId: "exec_1",
          durationMs: 1,
          outcome: { status: "succeeded", resultChars: 1, truncated: false },
        },
      };
    case "approval.required":
      return {
        ...envelope,
        type,
        payload: {
          approvalId: "apr_1",
          callOrdinal: 1,
          toolId: "echo",
          risk: "medium",
          summary: "Echo (echo, medium risk)",
          expiresAt: "2026-01-02T03:14:05.678Z",
        },
      };
    case "approval.decided":
      return { ...envelope, type, payload: { approvalId: "apr_1", status: "approved" } };
  }
}

export function makeDelta(seq: number, text: string): AntonEvent {
  return {
    type: "assistant.delta",
    version: 1,
    runId: "run_1",
    conversationId: "conv_1",
    seq,
    timestamp: "2026-01-02T03:04:05.678Z",
    payload: { messageId: "msg_1", text },
  };
}

export interface SubscribeCall {
  readonly runId: string;
  readonly afterSeq: number | undefined;
}

/** A scripted `EventBus`: the test decides what `subscribe` answers and pushes live events itself. */
export class StubEventBus implements EventBus {
  result: SubscribeResult | (() => SubscribeResult) = { status: "unknown-run" };
  readonly calls: SubscribeCall[] = [];
  private readonly listeners = new Set<EventListener>();

  get subscriberCount(): number {
    return this.listeners.size;
  }

  publish(): AntonEvent {
    throw new Error("The stub bus does not publish.");
  }

  subscribe(runId: string, listener: EventListener, options?: SubscribeOptions): SubscribeResult {
    this.calls.push({ runId, afterSeq: options?.afterSeq });
    const result = typeof this.result === "function" ? this.result() : this.result;
    if (result.status !== "subscribed") {
      return result;
    }
    this.listeners.add(listener);
    return {
      status: "subscribed",
      replay: result.replay,
      runEnded: result.runEnded,
      subscription: {
        unsubscribe: () => {
          this.listeners.delete(listener);
        },
      },
    };
  }

  emit(event: AntonEvent): void {
    for (const listener of [...this.listeners]) {
      listener.onEvent(event);
    }
  }

  close(reason: EventStreamCloseReason): void {
    for (const listener of [...this.listeners]) {
      this.listeners.delete(listener);
      listener.onClose(reason);
    }
  }
}

export class ManualScheduler {
  private readonly ticks = new Set<() => void>();

  readonly schedule: IntervalScheduler = (tick) => {
    this.ticks.add(tick);
    return () => {
      this.ticks.delete(tick);
    };
  };

  get activeCount(): number {
    return this.ticks.size;
  }

  tick(): void {
    for (const tick of [...this.ticks]) {
      tick();
    }
  }
}

export async function waitUntil(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const stepMs = 10;
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for a condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}
