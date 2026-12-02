import type { Clock, JsonObject, MessageRepository, MessageStatus } from "@anton/domain";
import { EventBusError, assistantMessage } from "@anton/domain";
import { safeRunError } from "@anton/shared";
import type { Logger } from "../logging/logger.js";
import type { ActiveRun, ActiveRuns } from "./active-runs.js";
import { describeError } from "./log-fields.js";
import { normalizeUsage } from "./normalize-usage.js";
import type { RunPublisher } from "./run-event-publisher.js";
import type { RunOutcome } from "./run-outcome.js";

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
  readonly activeRuns: ActiveRuns;
  readonly providerId: string;
  readonly clock: Clock;
  readonly logger: Logger;
}

export type SettleRun = (context: RunContext, outcome: RunOutcome) => void;

/**
 * Closure factory. The returned function persists the final message, publishes the one terminal
 * event and frees the slot. It never throws and always releases the slot, so a fault in any step
 * cannot leave a conversation locked or a message `streaming`.
 */
export function createRunSettler(deps: SettleDeps): SettleRun {
  const { messages, activeRuns, providerId, clock, logger } = deps;

  function settle(context: RunContext, outcome: RunOutcome): void {
    if (context.settled) {
      return;
    }
    context.settled = true;
    context.cancelDeadline();
    const { runId, conversationId } = context.run;
    try {
      const finalOutcome = persist(context, outcome);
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
  function persist(context: RunContext, outcome: RunOutcome): RunOutcome {
    if (outcome.kind !== "completed") {
      tryTransition(context, outcome.kind === "failed" ? "failed" : "cancelled", outcome.text);
      return outcome;
    }
    try {
      transition(context, "complete", outcome.text, completionMetadata(outcome));
      return outcome;
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "persisting answer failed",
      );
      const failed: RunOutcome = {
        kind: "failed",
        text: outcome.text,
        error: safeRunError("internal", false),
      };
      tryTransition(context, "failed", outcome.text);
      return failed;
    }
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
    const { inputTokens, outputTokens, costUsd } = normalizeUsage(outcome.usage);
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
