import type { Message } from "@anton/domain";
import { DEFAULT_RUN_RESULT_BUDGET_CHARS } from "../tool-execution/contracts.js";
import { createResultBudget } from "../tool-execution/result-budget.js";
import type { AgentLoopDeps } from "./ports.js";
import type { AgentRunInput, LoopState } from "./types.js";

/** What every step of one run reads: the fixed input, the injected ports and the mutable state. */
export interface RunContext {
  readonly input: AgentRunInput;
  readonly deps: AgentLoopDeps;
  readonly state: LoopState;
}

export function createRunContext(input: AgentRunInput, deps: AgentLoopDeps): RunContext {
  const messages: Message[] = [...input.messages];
  const { resume } = input;
  const state: LoopState = {
    round: resume?.roundsDone ?? 0,
    executionsUsed: resume?.executionsRecorded ?? 0,
    ordinal: resume?.executionsRecorded ?? 0,
    seenCallIds: collectHistoricCallIds(messages),
    usage: resume?.usage ?? null,
    retriesUsed: 0,
    // Exactly one budget per run: every tool call of the run draws from it.
    resultBudget: createResultBudget(deps.resultBudgetChars ?? DEFAULT_RUN_RESULT_BUDGET_CHARS),
    messages,
    // A resumed run has no streaming placeholder: the paused round is already settled.
    openMessageId: resume === undefined ? input.initialMessageId : null,
  };
  return { input, deps, state };
}

/**
 * Call ids of earlier turns count as seen, so a model that reuses one in a new response is a
 * malformed response (the loop's rule) and not an adapter error in the middle of the run.
 */
function collectHistoricCallIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls) ids.add(call.id);
  }
  return ids;
}

/** The streaming message of the current model call. Null here is a bug in the loop itself. */
export function requireOpenMessage(state: LoopState): string {
  if (state.openMessageId === null) {
    throw new Error("The loop has no open assistant message.");
  }
  return state.openMessageId;
}

export function elapsedMs(run: RunContext): number {
  return run.deps.clock.now().getTime() - run.input.startedAtMs;
}

export function wallClockExceeded(run: RunContext): boolean {
  return elapsedMs(run) >= run.deps.limits.maxWallClockMs;
}
