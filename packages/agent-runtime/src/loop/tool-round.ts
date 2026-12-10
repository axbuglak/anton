import { assistantMessage } from "@anton/domain";
import type { ToolCall, Usage } from "@anton/domain";
import { isAwaitingApproval } from "../tool-execution/contracts.js";
import type { ToolAwaitingApproval, ToolCallScope } from "../tool-execution/contracts.js";
import {
  awaitingApprovalOutcome,
  cancelledOutcome,
  internalFailureOutcome,
  limitOutcome,
  malformedResponseOutcome,
} from "./outcomes.js";
import { requireOpenMessage, wallClockExceeded } from "./run-context.js";
import type { RunContext } from "./run-context.js";
import type { LoopOutcome } from "./types.js";

/** What a `tool_calls` turn handed back, plus the tool IDs this round offered to the model. */
export interface ToolRoundRequest {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: Usage | null;
  readonly offeredToolIds: ReadonlySet<string>;
}

/**
 * Handles one `tool_calls` turn: checks the response, enforces the round and execution limits
 * before anything is stored, then persists the round and runs its calls one at a time.
 * Returns an outcome when the run ends here, or null when the model should be called again.
 */
export async function runToolRound(
  run: RunContext,
  request: ToolRoundRequest,
): Promise<LoopOutcome | null> {
  const { deps, state } = run;
  if (!isWellFormed(run, request)) return malformedResponseOutcome(run, request.text);
  if (state.round >= deps.limits.maxToolRounds) {
    return limitOutcome(run, "max_tool_rounds", request.text);
  }
  if (state.executionsUsed + request.toolCalls.length > deps.limits.maxToolExecutions) {
    return limitOutcome(run, "max_tool_executions", request.text);
  }

  // Nothing was stored yet, so a cancel here leaves no half-written round behind.
  if (run.input.signal.aborted) return cancelledOutcome(run, request.text);

  try {
    for (const call of request.toolCalls) state.seenCallIds.add(call.id);
    const messageId = storeRound(run, request);
    return await executeCalls(run, {
      calls: request.toolCalls,
      offeredToolIds: request.offeredToolIds,
      messageId,
      resumed: false,
    });
  } catch (error) {
    // While the round is not stored, the open message still holds the model's text.
    return internalFailureOutcome(run, error, state.openMessageId === null ? "" : request.text);
  }
}

/** Calls without an offered tool, an empty list, and repeated call ids are the model's fault. */
function isWellFormed(run: RunContext, request: ToolRoundRequest): boolean {
  const { toolCalls, offeredToolIds } = request;
  if (toolCalls.length === 0 || offeredToolIds.size === 0) return false;
  const idsInResponse = new Set(toolCalls.map((call) => call.id));
  if (idsInResponse.size !== toolCalls.length) return false;
  return toolCalls.every((call) => !run.state.seenCallIds.has(call.id));
}

/** Persists the settled round and moves the run to `tool_running`. Returns the settled message id. */
function storeRound(run: RunContext, request: ToolRoundRequest): string {
  const { deps, state } = run;
  const messageId = requireOpenMessage(state);
  deps.transcript.completeToolRound(messageId, request.text, request.toolCalls, {
    round: state.round + 1,
    usage: request.usage,
  });
  state.openMessageId = null;
  state.messages.push(assistantMessage(request.text, request.toolCalls));
  if (request.text !== "") deps.events.assistantMessage(messageId, request.text);
  deps.runState.advance("tool_policy_check", "tool_calls_requested");
  deps.runState.advance("tool_running", "tools_started");
  deps.logger.info(
    { runId: run.input.runId, round: state.round + 1, calls: request.toolCalls.length },
    "Tool round requested.",
  );
  return messageId;
}

interface CallsToExecute {
  readonly calls: readonly ToolCall[];
  readonly offeredToolIds: ReadonlySet<string>;
  readonly messageId: string;
  /** True when the first call is the one the run was paused on (it was announced already). */
  readonly resumed: boolean;
}

/**
 * Finishes the round a paused run was in (P5-03, ADR-0039): the first pending call is the one the
 * approval was for, the rest of the round follows as usual. Same executor, same event shapes, same
 * limits: there is no second code path for resume.
 */
export async function resumeToolRound(
  run: RunContext,
  offeredToolIds: ReadonlySet<string>,
): Promise<LoopOutcome | null> {
  const { resume } = run.input;
  if (resume === undefined) throw new Error("The loop has no state to resume from.");
  try {
    return await executeCalls(run, {
      calls: resume.pendingCalls,
      offeredToolIds,
      messageId: resume.roundMessageId,
      resumed: true,
    });
  } catch (error) {
    return internalFailureOutcome(run, error);
  }
}

async function executeCalls(run: RunContext, round: CallsToExecute): Promise<LoopOutcome | null> {
  const { deps, input, state } = run;
  const { messageId } = round;
  const request = { offeredToolIds: round.offeredToolIds };
  for (const [index, call] of round.calls.entries()) {
    // The paused call was announced before the pause: it is not announced twice.
    const isResumedCall = round.resumed && index === 0;
    if (input.signal.aborted) return cancelledOutcome(run);
    if (wallClockExceeded(run)) {
      finishRound(run);
      return limitOutcome(run, "max_wall_clock", "");
    }

    state.ordinal += 1;
    const callOrdinal = state.ordinal;
    const toolId = offeredToolId(deps.catalog, request.offeredToolIds, call.name);
    if (!isResumedCall) {
      deps.events.toolRequested({ messageId, callOrdinal, toolId });
      deps.events.toolStarted({ callOrdinal, toolId });
    }

    const scope: ToolCallScope = {
      runId: input.runId,
      conversationId: input.conversationId,
      callOrdinal,
      signal: input.signal,
      offeredToolIds: request.offeredToolIds,
      grantedPermissions: deps.grantedPermissions,
      resultBudget: state.resultBudget,
      ...(isResumedCall ? { resumedFromApproval: true } : {}),
    };
    const startedAtMs = deps.clock.now().getTime();
    const result = await deps.executor.executeOrPause(call, scope);
    if (isAwaitingApproval(result)) {
      // A cancel (user, deadline or shutdown) that fired while policy or the gate ran must win:
      // pausing now would park a run nobody can stop. The server revokes the approval it created.
      if (isAborted(input.signal)) return cancelledOutcome(run);
      return pauseForApproval(run, result);
    }
    const durationMs = Math.max(0, Math.round(deps.clock.now().getTime() - startedAtMs));

    state.executionsUsed += 1;
    deps.transcript.appendToolResult(result.message, {
      executionId: result.executionId,
      callOrdinal,
      status: result.outcome.status,
    });
    state.messages.push(result.message);
    deps.events.toolCompleted({
      callOrdinal,
      toolId,
      executionId: result.executionId,
      durationMs,
      outcome: result.outcome,
    });

    // The signal may have fired while the tool ran: TypeScript cannot see that across the await.
    if (result.outcome.status === "cancelled" || isAborted(input.signal)) {
      return cancelledOutcome(run);
    }
  }
  finishRound(run);
  return null;
}

/**
 * The call needs the user's decision. The run state is persisted BEFORE the event is published, so
 * a client that sees `approval.required` finds the run waiting. Nothing stays open in memory: the
 * round message is settled, earlier results are stored, and the pending calls are rebuilt from
 * those rows on resume.
 */
function pauseForApproval(run: RunContext, paused: ToolAwaitingApproval): LoopOutcome {
  const { deps, state } = run;
  state.ordinal = paused.callOrdinal;
  deps.runState.advance("awaiting_approval", "approval_required");
  const approval = paused.awaitingApproval;
  deps.events.approvalRequired({
    approvalId: approval.approvalId,
    callOrdinal: paused.callOrdinal,
    toolId: approval.toolId,
    risk: approval.risk,
    summary: approval.summary,
    expiresAt: approval.expiresAt,
  });
  return awaitingApprovalOutcome(run, approval.approvalId);
}

/** Only an offered tool is named in events: a registered but hidden one is not the client's business. */
function offeredToolId(
  catalog: RunContext["deps"]["catalog"],
  offeredToolIds: ReadonlySet<string>,
  name: string,
): string | null {
  if (!offeredToolIds.has(name)) return null;
  return catalog.get(name)?.id ?? null;
}

/** Moves to the next model call: the run state, the round counter and a fresh placeholder. */
function finishRound(run: RunContext): void {
  const { deps, state } = run;
  deps.runState.advance("continuing_model", "tools_finished");
  state.round += 1;
  state.openMessageId = deps.transcript.openAssistantMessage();
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}
