import type {
  Clock,
  JsonObject,
  MessageRepository,
  MessageStatus,
  RunChange,
  RunError,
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
import type { RunOutcome } from "./run-outcome.js";
import { StaleRunError } from "./run-tracker.js";
import type { RunTracker } from "./run-tracker.js";

/** Every run is in `model_running` when it settles: tool states arrive with P3-04. */
const SETTLING_STATUS = "model_running";
/** One retry covers a transient lock (SQLITE_BUSY) without delaying the terminal event for long. */
const TERMINAL_ADVANCE_ATTEMPTS = 2;

export interface RunContext {
  readonly run: ActiveRun;
  readonly assistantMessageId: string;
  readonly publisher: RunPublisher;
  readonly startedAtMs: number;
  /** Text chunks published to clients, for the end-of-run log line. */
  readonly stats: { deltaCount: number };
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

export type SettleRun = (context: RunContext, outcome: RunOutcome, trigger?: SettleTrigger) => void;

/**
 * Closure factory. The returned function persists the final message, moves the run to its terminal
 * status, publishes the one terminal event and frees the slot, in that order, so a client that sees
 * the event finds the stored state final. It never throws and always releases the slot, so a fault
 * in any step cannot leave a conversation locked or a message `streaming`.
 */
export function createRunSettler(deps: SettleDeps): SettleRun {
  const { messages, runTracker, activeRuns, providerId, clock, logger } = deps;

  function settle(context: RunContext, outcome: RunOutcome, trigger?: SettleTrigger): void {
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
          assistantMessageId: context.assistantMessageId,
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
    outcome: RunOutcome,
    trigger: SettleTrigger | undefined,
  ): RunOutcome {
    const { runId } = context.run;
    switch (outcome.kind) {
      case "completed":
        return persistCompleted(context, outcome);
      case "failed":
        tryTransition(context, "failed", outcome.text);
        advanceRunTerminal(runId, {
          expected: SETTLING_STATUS,
          next: "failed",
          reason: failureReason(outcome.error, trigger),
          error: outcome.error,
        });
        return outcome;
      case "cancelled":
        tryTransition(context, "cancelled", outcome.text);
        advanceRunTerminal(runId, {
          expected: SETTLING_STATUS,
          next: "cancelled",
          reason: deps.isShuttingDown() ? "server_shutdown" : "user_cancel",
        });
        return outcome;
    }
  }

  function persistCompleted(
    context: RunContext,
    outcome: Extract<RunOutcome, { kind: "completed" }>,
  ): RunOutcome {
    const { runId } = context.run;
    try {
      transition(context, "complete", outcome.text, completionMetadata(outcome));
    } catch (error) {
      logger.error({ runId, ...describeError(error) }, "persisting answer failed");
      return persistFailedWrite(context, outcome.text);
    }
    advanceRunTerminal(runId, {
      expected: SETTLING_STATUS,
      next: "completed",
      reason: "answer_complete",
      finishReason: outcome.finishReason,
      ...(outcome.usage === null ? {} : { usage: storableUsage(outcome.usage) }),
    });
    return outcome;
  }

  function persistFailedWrite(context: RunContext, text: string): RunOutcome {
    const error = safeRunError("internal", false);
    tryTransition(context, "failed", text);
    advanceRunTerminal(context.run.runId, {
      expected: SETTLING_STATUS,
      next: "failed",
      reason: "persist_failed",
      error,
    });
    return { kind: "failed", text, error };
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
    next: MessageStatus,
    text: string,
    providerMetadata?: JsonObject,
  ): void {
    const result = messages.transitionStatus(
      context.run.conversationId,
      context.assistantMessageId,
      {
        expected: "streaming",
        next,
        message: assistantMessage(text),
        ...(providerMetadata === undefined ? {} : { providerMetadata }),
      },
    );
    if (result.outcome === "stale") {
      logger.warn(
        { runId: context.run.runId, actualStatus: result.actualStatus },
        "assistant message was already finalized",
      );
    }
  }

  function tryTransition(context: RunContext, next: MessageStatus, text: string): void {
    try {
      transition(context, next, text);
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "persisting status failed",
      );
    }
  }

  function completionMetadata(outcome: Extract<RunOutcome, { kind: "completed" }>): JsonObject {
    const { inputTokens, outputTokens, costUsd } = storableUsage(outcome.usage);
    return {
      providerId,
      finishReason: outcome.finishReason,
      usage: { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) },
    };
  }

  function publishTerminal(context: RunContext, outcome: RunOutcome): void {
    const { publisher } = context;
    switch (outcome.kind) {
      case "completed":
        tryPublish(context, () => {
          publisher.assistantMessage(outcome.text);
        });
        tryPublish(context, () => {
          publisher.completed(outcome.finishReason, normalizeUsage(outcome.usage));
        });
        return;
      case "failed":
        tryPublish(context, () => {
          publisher.failed(outcome.error);
        });
        return;
      case "cancelled":
        tryPublish(context, () => {
          publisher.cancelled();
        });
        return;
    }
  }

  // The bus refusing the event as invalid must not leave the run without a terminal event: a live
  // run is never evicted, so enough of them would exhaust the bus. A fixed `run.failed` always
  // passes the schema. A closed bus is the one refusal that is only logged: nothing can be done.
  function tryPublish(context: RunContext, publish: () => void): void {
    try {
      publish();
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "terminal publish failed",
      );
      if (error instanceof EventBusError && error.code === "invalid_event") {
        publishFallbackFailure(context);
      }
    }
  }

  function publishFallbackFailure(context: RunContext): void {
    try {
      context.publisher.failed(safeRunError("internal", false));
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "fallback terminal publish failed",
      );
    }
  }

  return settle;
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
function storableUsage(usage: Usage | null): Usage {
  const { inputTokens, outputTokens, costUsd } = normalizeUsage(usage);
  return { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
}
