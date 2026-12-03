import { assistantMessage } from "@anton/domain";
import type { ToolCall, Usage } from "@anton/domain";
import type { ToolCallScope } from "../tool-execution/contracts.js";
import {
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
    return await executeCalls(run, request, messageId);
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

async function executeCalls(
  run: RunContext,
  request: ToolRoundRequest,
  messageId: string,
): Promise<LoopOutcome | null> {
  const { deps, input, state } = run;
  for (const call of request.toolCalls) {
    if (input.signal.aborted) return cancelledOutcome(run);
    if (wallClockExceeded(run)) {
      finishRound(run);
      return limitOutcome(run, "max_wall_clock", "");
    }

    state.ordinal += 1;
    const callOrdinal = state.ordinal;
    const toolId = offeredToolId(deps.catalog, request.offeredToolIds, call.name);
    deps.events.toolRequested({ messageId, callOrdinal, toolId });
    deps.events.toolStarted({ callOrdinal, toolId });

    const scope: ToolCallScope = {
      runId: input.runId,
      conversationId: input.conversationId,
      callOrdinal,
      signal: input.signal,
      offeredToolIds: request.offeredToolIds,
      grantedPermissions: deps.grantedPermissions,
      resultBudget: state.resultBudget,
    };
    const startedAtMs = deps.clock.now().getTime();
    const result = await deps.executor.execute(call, scope);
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
