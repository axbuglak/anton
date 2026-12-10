import type { EndedOutcome } from "@anton/agent-runtime";
import type {
  ApprovalRequiredEvent,
  Clock,
  JsonObject,
  MessageRepository,
  MessageStatus,
  RunChange,
  RunError,
  RunStatus,
  RunTransitionReason,
  Usage,
} from "@anton/domain";
import { EventBusError, assistantMessage } from "@anton/domain";
import { safeRunError } from "@anton/shared";
import type { Logger } from "../logging/logger.js";
import type { ActiveRun, ActiveRuns } from "./active-runs.js";
import { describeError } from "./log-fields.js";
import { normalizeUsage } from "./normalize-usage.js";
import type { RunPublisher } from "./run-event-publisher.js";
import { StaleRunError } from "./run-tracker.js";
import type { RunTracker } from "./run-tracker.js";

/** One retry covers a transient lock (SQLITE_BUSY) without delaying the terminal event for long. */
const TERMINAL_ADVANCE_ATTEMPTS = 2;

/**
 * Counts and a version id, never text: stored in the metadata of the final answer (and of the
 * first tool round) so a stored answer says how much context it was given (P3-05, ADR-0024).
 */
export interface ContextMetadata {
  readonly promptVersion: string;
  readonly estimatedInputTokens: number;
  readonly budgetTokens: number;
  readonly turnsKept: number;
  readonly turnsDropped: number;
  readonly toolExchangesKept: number;
}

export interface RunContext {
  readonly run: ActiveRun;
  readonly contextMetadata: ContextMetadata;
  readonly publisher: RunPublisher;
  readonly startedAtMs: number;
  /** The validated user message text that started the run. */
  readonly userText: string;
  /** Text chunks published to clients, for the end-of-run log line. */
  readonly stats: { deltaCount: number };
  /**
   * The run's status as stored. The loop ports keep it current, and `settle` uses it as the
   * compare-and-set `expected`, because a run can end in any of the loop's transient states.
   */
  status: RunStatus;
  /** The assistant message still streaming, or null between a tool round and the next call. */
  openMessageId: string | null;
  /** The newest assistant message of the run, for the end-of-run log line and the first placeholder. */
  lastMessageId: string;
  /** `approval.required` waiting for the slot to be released (see `parkRun`). */
  pendingApprovalEvent?: ApprovalRequiredEvent["payload"];
  /** Makes `settle` idempotent: the first outcome wins. */
  settled: boolean;
  /** Cancels the run deadline timer. `settle` calls it, so no timer outlives its run. */
  cancelDeadline(): void;
}

export interface SettleDeps {
  readonly messages: MessageRepository;
  readonly runTracker: RunTracker;
  readonly activeRuns: ActiveRuns;
  readonly providerId: string;
  readonly clock: Clock;
  readonly logger: Logger;
  /** True once a shutdown started, which tells a cancel by shutdown from a cancel by the user. */
  readonly isShuttingDown: () => boolean;
}

/** Why the outcome came about, when the outcome alone does not say. */
export type SettleTrigger = "deadline";

export type SettleRun = (
  context: RunContext,
  outcome: EndedOutcome,
  trigger?: SettleTrigger,
) => void;

/**
 * Closure factory. The returned function persists the final message, moves the run to its terminal
 * status, publishes the one terminal event and frees the slot, in that order, so a client that sees
 * the event finds the stored state final. It never throws and always releases the slot, so a fault
 * in any step cannot leave a conversation locked or a message `streaming`.
 */
export function createRunSettler(deps: SettleDeps): SettleRun {
  const { messages, runTracker, activeRuns, providerId, clock, logger } = deps;

  function settle(context: RunContext, outcome: EndedOutcome, trigger?: SettleTrigger): void {
    if (context.settled) {
      return;
    }
    context.settled = true;
    context.cancelDeadline();
    const { runId, conversationId } = context.run;
    try {
      const finalOutcome = persist(context, outcome, trigger);
      publishTerminal(context, finalOutcome);
      logger.info(
        {
          runId,
          conversationId,
          assistantMessageId: context.lastMessageId,
          outcome: finalOutcome.kind,
          durationMs: clock.now().getTime() - context.startedAtMs,
          deltaCount: context.stats.deltaCount,
          outputChars: finalOutcome.text.length,
        },
        "run settled",
      );
    } catch (error) {
      logger.error({ runId, ...describeError(error) }, "run settle failed");
    } finally {
      // Right after the terminal publish, so a client that reacts to it finds the slot free.
      activeRuns.release(runId);
    }
  }

  // Returns the outcome that was actually stored, which differs from the input when the
  // final write of a completed answer fails.
  function persist(
    context: RunContext,
    outcome: EndedOutcome,
    trigger: SettleTrigger | undefined,
  ): EndedOutcome {
    const { runId } = context.run;
    switch (outcome.kind) {
      case "completed":
        return persistCompleted(context, outcome);
      case "failed":
        tryTransition(context, outcome.openMessageId, "failed", outcome.text);
        advanceRunTerminal(runId, {
          expected: context.status,
          next: "failed",
          reason: failureReason(outcome.error, trigger),
          error: outcome.error,
          ...usageChange(outcome.usage),
        });
        return outcome;
      case "cancelled":
        tryTransition(context, outcome.openMessageId, "cancelled", outcome.text);
        advanceRunTerminal(runId, {
          expected: context.status,
          next: "cancelled",
          reason: deps.isShuttingDown() ? "server_shutdown" : "user_cancel",
          ...usageChange(outcome.usage),
        });
        return outcome;
    }
  }

  function persistCompleted(
    context: RunContext,
    outcome: Extract<EndedOutcome, { kind: "completed" }>,
  ): EndedOutcome {
    const { runId } = context.run;
    try {
      transition(
        context,
        outcome.finalMessageId,
        "complete",
        outcome.text,
        completionMetadata(outcome, context.contextMetadata),
      );
    } catch (error) {
      logger.error({ runId, ...describeError(error) }, "persisting answer failed");
      return persistFailedWrite(context, outcome);
    }
    advanceRunTerminal(runId, {
      expected: context.status,
      next: "completed",
      // A limit stop is a normal completion, told apart by its reason.
      reason: outcome.limit === null ? "answer_complete" : "limit_reached",
      finishReason: outcome.finishReason,
      ...usageChange(outcome.usage),
    });
    return outcome;
  }

  function persistFailedWrite(
    context: RunContext,
    outcome: Extract<EndedOutcome, { kind: "completed" }>,
  ): EndedOutcome {
    const error = safeRunError("internal", false);
    tryTransition(context, outcome.finalMessageId, "failed", outcome.text);
    advanceRunTerminal(context.run.runId, {
      expected: context.status,
      next: "failed",
      reason: "persist_failed",
      error,
      ...usageChange(outcome.usage),
    });
    return {
      kind: "failed",
      text: outcome.text,
      error,
      cause: "internal",
      usage: outcome.usage,
      openMessageId: outcome.finalMessageId,
    };
  }

  // The message is already final, so a failed run write is retried once in the same settle. If it
  // fails twice the run stays transient and is only logged: the answer is stored and sent, and the
  // next send repairs the run (the orphan self-heal in send-message). A stale result is not retried:
  // another writer already moved the run.
  function advanceRunTerminal(runId: string, change: RunChange): void {
    let lastError: unknown;
    for (let attempt = 1; attempt <= TERMINAL_ADVANCE_ATTEMPTS; attempt += 1) {
      try {
        runTracker.advance(runId, change);
        return;
      } catch (error) {
        if (error instanceof StaleRunError) {
          logger.warn({ runId, actualStatus: error.actualStatus }, "run was already moved");
          return;
        }
        lastError = error;
      }
    }
    logger.error(
      { runId, next: change.next, ...describeError(lastError) },
      "run terminal transition failed",
    );
  }

  function transition(
    context: RunContext,
    messageId: string | null,
    next: MessageStatus,
    text: string,
    providerMetadata?: JsonObject,
  ): void {
    // A tool round settled the last message and no new one was opened: nothing is streaming.
    if (messageId === null) {
      return;
    }
    const result = messages.transitionStatus(context.run.conversationId, messageId, {
      expected: "streaming",
      next,
      message: assistantMessage(text),
      ...(providerMetadata === undefined ? {} : { providerMetadata }),
    });
    if (result.outcome === "stale") {
      logger.warn(
        { runId: context.run.runId, actualStatus: result.actualStatus },
        "assistant message was already finalized",
      );
    }
  }

  function tryTransition(
    context: RunContext,
    messageId: string | null,
    next: MessageStatus,
    text: string,
  ): void {
    try {
      transition(context, messageId, next, text);
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "persisting status failed",
      );
    }
  }

  function completionMetadata(
    outcome: Extract<EndedOutcome, { kind: "completed" }>,
    contextMetadata: ContextMetadata,
  ): JsonObject {
    const { inputTokens, outputTokens, costUsd } = storableUsage(outcome.usage);
    return {
      providerId,
      finishReason: outcome.finishReason,
      usage: { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) },
      context: { ...contextMetadata },
      // Only a limit stop sets it, so a normal answer stores the same metadata as before.
      ...(outcome.limit === null ? {} : { limitReached: outcome.limit }),
    };
  }

  function publishTerminal(context: RunContext, outcome: EndedOutcome): void {
    const { publisher } = context;
    switch (outcome.kind) {
      case "completed":
        tryPublish(context, outcome, () => {
          publisher.assistantMessage(outcome.finalMessageId, outcome.text);
        });
        tryPublish(context, outcome, () => {
          publisher.completed(
            outcome.finalMessageId,
            outcome.finishReason,
            normalizeUsage(outcome.usage),
          );
        });
        return;
      // Only the message that was still open is stopped. Between rounds none is open, and the
      // newest message is a settled round that must stay complete in the client.
      case "failed":
        tryPublish(context, outcome, () => {
          publisher.failed(outcome.openMessageId, outcome.error);
        });
        return;
      case "cancelled":
        tryPublish(context, outcome, () => {
          publisher.cancelled(outcome.openMessageId);
        });
        return;
    }
  }

  // The bus refusing the event as invalid must not leave the run without a terminal event: a live
  // run is never evicted, so enough of them would exhaust the bus. A fixed `run.failed` always
  // passes the schema. A closed bus is the one refusal that is only logged: nothing can be done.
  function tryPublish(context: RunContext, outcome: EndedOutcome, publish: () => void): void {
    try {
      publish();
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "terminal publish failed",
      );
      if (error instanceof EventBusError && error.code === "invalid_event") {
        publishFallbackFailure(context, outcome);
      }
    }
  }

  function publishFallbackFailure(context: RunContext, outcome: EndedOutcome): void {
    try {
      context.publisher.failed(terminalMessageId(outcome), safeRunError("internal", false));
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "fallback terminal publish failed",
      );
    }
  }

  return settle;
}

/** The message a terminal event names: the answer that was stored, or the one left open. */
function terminalMessageId(outcome: EndedOutcome): string | null {
  return outcome.kind === "completed" ? outcome.finalMessageId : outcome.openMessageId;
}

/** An internal failure is not a provider fault, and a deadline is told apart by its trigger. */
function failureReason(error: RunError, trigger: SettleTrigger | undefined): RunTransitionReason {
  if (trigger === "deadline") {
    return "deadline_exceeded";
  }
  return error.code === "internal" ? "internal_error" : "provider_error";
}

/**
 * The normalized figures: 0 and 0 when the provider reported nothing. The message metadata stores
 * them as they are. The run row only stores what the provider really reported (callers skip this
 * for a null usage, so the row stays NULL: it is never estimated), while the event carries 0 and 0.
 */
export function storableUsage(usage: Usage | null): Usage {
  const { inputTokens, outputTokens, costUsd } = normalizeUsage(usage);
  return { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
}

/** The run row stores usage only when the provider reported some, so a null stays out. */
function usageChange(usage: Usage | null): { readonly usage?: Usage } {
  return usage === null ? {} : { usage: storableUsage(usage) };
}
