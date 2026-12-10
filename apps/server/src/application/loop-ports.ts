import type {
  LoopEvents,
  RunStatePort,
  ToolResultMeta,
  ToolRoundMeta,
  TranscriptPort,
} from "@anton/agent-runtime";
import { assistantMessage } from "@anton/domain";
import type {
  JsonObject,
  MessageRepository,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@anton/domain";
import type { ToolCatalog } from "@anton/tool-registry";
import type { ToolExecutor } from "@anton/agent-runtime";
import type { RunContext } from "./settle-run.js";
import { storableUsage } from "./settle-run.js";
import type { RunTracker } from "./run-tracker.js";

export interface LoopPortsDeps {
  readonly messages: MessageRepository;
  readonly runTracker: RunTracker;
  readonly providerId: string;
  readonly context: RunContext;
}

export interface LoopPorts {
  readonly transcript: TranscriptPort;
  readonly runState: RunStatePort;
  readonly events: LoopEvents;
}

/** Without a catalog the model is offered nothing, so the loop makes exactly one model call. */
export const NO_TOOLS_CATALOG: Pick<ToolCatalog, "get" | "listForModel"> = {
  get: () => undefined,
  listForModel: () => [],
};

/** Never reached: with no tools offered, every requested call is refused before execution. */
export const NO_TOOLS_EXECUTOR: ToolExecutor = {
  execute: () => Promise.reject(new Error("No tool executor is configured.")),
  executeOrPause: () => Promise.reject(new Error("No tool executor is configured.")),
};

/**
 * Adapters from the loop's ports to the server's storage, run tracker and event publisher
 * (Adapter). Each port writes through first and then updates the `RunContext` mirror, so the
 * settler always finds the real run status and the real open message.
 */
export function createLoopPorts(deps: LoopPortsDeps): LoopPorts {
  const { messages, runTracker, providerId, context } = deps;
  const { conversationId, runId } = context.run;
  const { publisher } = context;

  const transcript: TranscriptPort = {
    openAssistantMessage: () => {
      const stored = messages.append({
        conversationId,
        message: assistantMessage(""),
        status: "streaming",
      });
      context.openMessageId = stored.id;
      context.lastMessageId = stored.id;
      return stored.id;
    },
    completeToolRound: (messageId, text, toolCalls, meta) => {
      finalizeToolRound(messageId, text, toolCalls, meta);
      context.openMessageId = null;
    },
    appendToolResult: (message, meta) => {
      storeToolResult(message, meta);
    },
  };

  function finalizeToolRound(
    messageId: string,
    text: string,
    toolCalls: readonly ToolCall[],
    meta: ToolRoundMeta,
  ): void {
    const result = messages.transitionStatus(conversationId, messageId, {
      expected: "streaming",
      next: "complete",
      message: assistantMessage(text, toolCalls),
      providerMetadata: {
        providerId,
        finishReason: "tool_calls",
        round: meta.round,
        usage: usageMetadata(meta.usage),
        // Only the first round: later rounds add no new context, they extend the same run.
        ...(meta.round === 1 ? { context: { ...context.contextMetadata } } : {}),
      },
    });
    if (result.outcome === "stale") {
      throw new Error("The assistant message was already finalized.");
    }
  }

  // The content is the framed tool result, so it stays untrusted data inside the transcript. The
  // metadata holds ids and statuses only, like the audit rows.
  function storeToolResult(message: ToolResultMessage, meta: ToolResultMeta): void {
    messages.append({
      conversationId,
      message,
      status: "complete",
      providerMetadata: {
        toolExecutionId: meta.executionId,
        callOrdinal: meta.callOrdinal,
        outcome: meta.status,
      },
    });
  }

  const runState: RunStatePort = {
    advance: (next, reason) => {
      runTracker.advance(runId, { expected: context.status, next, reason });
      context.status = next;
    },
  };

  const events: LoopEvents = {
    assistantMessage: (messageId, text) => {
      publisher.assistantMessage(messageId, text);
    },
    toolRequested: (payload) => {
      publisher.toolRequested(payload);
    },
    toolStarted: (payload) => {
      publisher.toolStarted(payload);
    },
    toolCompleted: (payload) => {
      publisher.toolCompleted(payload);
    },
    // Held, not published: `parkRun` publishes it after the run's slot is released, so a decider
    // in this process that reacts to the event can resume at once instead of finding the slot
    // busy (ADR-0039).
    approvalRequired: (payload) => {
      context.pendingApprovalEvent = payload;
    },
  };

  return { transcript, runState, events };
}

function usageMetadata(usage: Usage | null): JsonObject {
  const { inputTokens, outputTokens, costUsd } = storableUsage(usage);
  return { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
}
