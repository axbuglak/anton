import type { RunError } from "@anton/domain";
import { readErrorClass } from "../tool-execution/error-class.js";
import { buildLimitNotice, composeLimitText, DEFAULT_MAX_TEXT_CHARS } from "./limit-notice.js";
import type { LimitKind } from "./limits.js";
import { requireOpenMessage } from "./run-context.js";
import type { RunContext } from "./run-context.js";
import type { LoopOutcome } from "./types.js";

// Fixed texts, same as `safeRunError` in @anton/shared (agent-runtime may not import it). The
// server settles a failure through `safeRunError`, so these never reach a client unchecked.
const MALFORMED_RESPONSE_ERROR: RunError = {
  code: "malformed-response",
  message: "The model service sent an answer that could not be read.",
  retryable: false,
};
const INTERNAL_ERROR: RunError = {
  code: "internal",
  message: "Something went wrong while answering.",
  retryable: false,
};

export function completedOutcome(
  run: RunContext,
  answer: { readonly text: string; readonly finishReason: "stop" | "length" },
): LoopOutcome {
  return {
    kind: "completed",
    text: answer.text,
    finishReason: answer.finishReason,
    usage: run.state.usage,
    limit: null,
    finalMessageId: requireOpenMessage(run.state),
  };
}

/**
 * A limit stop is a normal completion: the model's last words plus a fixed notice. The calls the
 * model asked for in this round were not persisted, and nothing more is sent to the model.
 */
export function limitOutcome(run: RunContext, limit: LimitKind, roundText: string): LoopOutcome {
  const notice = buildLimitNotice(limit, run.deps.limits);
  const maxChars = run.deps.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  run.deps.logger.warn(
    { runId: run.input.runId, limit, round: run.state.round },
    "Agent run stopped at a limit.",
  );
  return {
    kind: "completed",
    text: composeLimitText(roundText, notice, maxChars),
    finishReason: "stop",
    usage: run.state.usage,
    limit,
    finalMessageId: requireOpenMessage(run.state),
  };
}

/** A turn that failed with the fixed internal error was the application's fault (a refused bus event). */
export function providerFailureOutcome(
  run: RunContext,
  failure: { readonly text: string; readonly error: RunError },
): LoopOutcome {
  return {
    kind: "failed",
    text: failure.text,
    error: failure.error,
    cause: failure.error.code === INTERNAL_ERROR.code ? "internal" : "provider",
    usage: run.state.usage,
    openMessageId: run.state.openMessageId,
  };
}

export function malformedResponseOutcome(run: RunContext, text: string): LoopOutcome {
  run.deps.logger.warn({ runId: run.input.runId, round: run.state.round }, "Malformed tool calls.");
  return providerFailureOutcome(run, { text, error: MALFORMED_RESPONSE_ERROR });
}

/** A fault of the application itself (a repository, the pipeline, a bug): never the model's. */
export function internalFailureOutcome(run: RunContext, error: unknown, text = ""): LoopOutcome {
  run.deps.logger.error(
    { runId: run.input.runId, round: run.state.round, errorClass: readErrorClass(error) },
    "Agent loop failed internally.",
  );
  return {
    kind: "failed",
    text,
    error: INTERNAL_ERROR,
    cause: "internal",
    usage: run.state.usage,
    openMessageId: run.state.openMessageId,
  };
}

export function awaitingApprovalOutcome(run: RunContext, approvalId: string): LoopOutcome {
  run.deps.logger.info(
    { runId: run.input.runId, round: run.state.round, approvalId },
    "Agent run paused for approval.",
  );
  return { kind: "awaiting_approval", approvalId };
}

export function cancelledOutcome(run: RunContext, text = ""): LoopOutcome {
  return {
    kind: "cancelled",
    text,
    usage: run.state.usage,
    openMessageId: run.state.openMessageId,
  };
}
