import { systemMessage } from "@anton/domain";
import type { Message, StoredMessage, UserMessage } from "@anton/domain";
import { segmentTurns, selectTurnForm } from "./history-turns.js";
import type { HistoryTurn, TurnForms } from "./history-turns.js";
import { estimateMessageTokens, estimateToolDefinitionTokens } from "./message-tokens.js";
import { frameRetrievedItems } from "./untrusted-frame.js";
import {
  ContextBuildError,
  ESTIMATE_SAFETY_MARGIN,
  NON_LATIN1_CHARS_PER_TOKEN,
  RETRIEVED_BUDGET_FRACTION,
} from "./types.js";
import type { BuiltContext, ContextDeps, ContextInput, TokenEstimator } from "./types.js";

/**
 * Characters of framed text that cost one estimated token at worst (the estimator's non-Latin
 * rate with its safety margin). Frames are mostly JSON of notes in any language, so the share
 * of the budget is converted with the pessimistic rate: the retrieved items never take more than
 * `RETRIEVED_BUDGET_FRACTION` of the budget, whatever the script.
 */
const RETRIEVED_CHARS_PER_TOKEN = NON_LATIN1_CHARS_PER_TOKEN / ESTIMATE_SAFETY_MARGIN;

/**
 * Builds the messages of round 1: exactly one system message first, then a token-budgeted suffix
 * of whole turns (oldest to newest), the current user message last.
 *
 * - A turn is a user row plus everything up to the next user row. Turns are counted AFTER
 *   filtering, so rows that are never sent (failed, tool rows, ...) cannot push older turns out.
 * - The current user message (the last history row) is always included, even when it alone is
 *   over the budget: then `stats.overBudget` is true and nothing is truncated or rejected.
 * - Older turns are taken newest first in their FULL form (user, valid tool exchanges, plain
 *   answers) when it fits, else in their SLIM form (user and plain answers), else the walk
 *   stops: the window is always a contiguous suffix and the oldest turns fall out whole.
 *   Tool exchanges are only re-sent when tools are offered.
 * - Retrieved items are framed as untrusted data and become text parts BEFORE the user's text
 *   in the current user message only, so the question stays last. They are not stored.
 *
 * Stats (`stats` holds counts only):
 * - `turnsKept` counts turns in the output INCLUDING the current one; `turnsDropped` is every
 *   other turn of the history, whatever the reason (budget). Their sum is the number of turns.
 * - `incompleteExchangesDropped` sums, over the kept turns, the tool-call rows that could not
 *   be re-sent whole. Turns that were dropped for budget are not examined.
 * - `slimTurns` counts kept turns that had a sendable full form that did not fit.
 * - `estimatedInputTokens` is the system message, the offered tool definitions and the
 *   messages, all priced with the same estimator. It is at most `budgetTokens` unless
 *   `overBudget`.
 *
 * Pure: no I/O, no clock, inputs are not mutated. Stored tool row content is passed through byte
 * for byte, and `isError` is kept. It does NOT redact: the agent loop redacts every outgoing
 * request, so there is exactly one choke point. Throws `ContextBuildError` for a budget that is
 * not a positive integer and for a history that does not end with a user row.
 */
export function buildContext(input: ContextInput, deps: ContextDeps): BuiltContext {
  assertValidBudget(input.budgetTokens);
  const turns = segmentTurns(input.history);
  const currentTurn = findCurrentTurn(input.history, turns);
  const currentMessage = currentTurn.user.message;
  if (currentMessage.role !== "user") {
    throw new ContextBuildError("no_current_user_message");
  }

  const estimate = deps.estimateTokens;
  const system = systemMessage(input.systemPrompt);
  const retrieved = frameRetrieved(input);
  const current = withRetrievedFrames(currentMessage, retrieved.frames);
  const fixedTokens =
    estimateMessageTokens(system, estimate) +
    sum(input.offeredTools.map((tool) => estimateToolDefinitionTokens(tool, estimate))) +
    estimateMessageTokens(current, estimate);

  const window = selectWindow({
    olderTurns: turns.slice(0, -1),
    includeToolExchanges: input.offeredTools.length > 0,
    availableTokens: input.budgetTokens - fixedTokens,
    estimate,
  });

  const messages: Message[] = [system, ...window.messages, current];
  const turnsKept = window.turnsKept + 1;
  return {
    messages,
    stats: {
      estimatedInputTokens: fixedTokens + window.tokens,
      budgetTokens: input.budgetTokens,
      turnsKept,
      turnsDropped: turns.length - turnsKept,
      toolExchangesKept: window.toolExchangesKept,
      incompleteExchangesDropped: window.incompleteExchangesDropped,
      retrievedItems: retrieved.count,
      slimTurns: window.slimTurns,
      overBudget: fixedTokens > input.budgetTokens,
    },
  };
}

function assertValidBudget(budgetTokens: number): void {
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0) {
    throw new ContextBuildError("invalid_budget");
  }
}

function findCurrentTurn(
  history: readonly StoredMessage[],
  turns: readonly HistoryTurn[],
): HistoryTurn {
  const lastRow = history.at(-1);
  const lastTurn = turns.at(-1);
  if (lastRow?.message.role !== "user" || lastTurn === undefined) {
    throw new ContextBuildError("no_current_user_message");
  }
  return lastTurn;
}

function frameRetrieved(input: ContextInput): { frames: string[]; count: number } {
  if (input.retrieved.length === 0) {
    return { frames: [], count: 0 };
  }
  const budgetChars = Math.floor(
    RETRIEVED_BUDGET_FRACTION * input.budgetTokens * RETRIEVED_CHARS_PER_TOKEN,
  );
  return frameRetrievedItems(input.retrieved, budgetChars);
}

function withRetrievedFrames(message: UserMessage, frames: readonly string[]): UserMessage {
  if (frames.length === 0) {
    return message;
  }
  const frameParts = frames.map((text) => ({ type: "text" as const, text }));
  return { role: "user", content: [...frameParts, ...message.content] };
}

interface WindowRequest {
  readonly olderTurns: readonly HistoryTurn[];
  readonly includeToolExchanges: boolean;
  /** May be negative: the fixed parts alone are over the budget. */
  readonly availableTokens: number;
  readonly estimate: TokenEstimator;
}

interface Window {
  /** Oldest turn first. */
  readonly messages: Message[];
  readonly tokens: number;
  readonly turnsKept: number;
  readonly toolExchangesKept: number;
  readonly incompleteExchangesDropped: number;
  readonly slimTurns: number;
}

// Newest first, so a stop leaves a contiguous suffix and the call ids of newer exchanges are
// known when an older exchange is checked for a collision.
function selectWindow(request: WindowRequest): Window {
  const usedCallIds = new Set<string>();
  const keptNewestFirst: Message[][] = [];
  let tokens = 0;
  let toolExchangesKept = 0;
  let incompleteExchangesDropped = 0;
  let slimTurns = 0;

  for (let index = request.olderTurns.length - 1; index >= 0; index -= 1) {
    const turn = request.olderTurns[index];
    if (turn === undefined) {
      break;
    }
    const forms = selectTurnForm(turn, {
      includeToolExchanges: request.includeToolExchanges,
      usedCallIds,
    });
    const remaining = request.availableTokens - tokens;
    const fullTokens = forms.full === null ? null : priceOf(forms.full, request.estimate);
    const slimTokens = priceOf(forms.slim, request.estimate);

    if (fullTokens !== null && forms.full !== null && fullTokens <= remaining) {
      keptNewestFirst.push(forms.full);
      tokens += fullTokens;
      toolExchangesKept += forms.exchangeCount;
      forms.callIds.forEach((id) => usedCallIds.add(id));
    } else if (slimTokens <= remaining) {
      keptNewestFirst.push(forms.slim);
      tokens += slimTokens;
      slimTurns += isFullFormAvailable(forms) ? 1 : 0;
    } else {
      break;
    }
    incompleteExchangesDropped += forms.incompleteExchangesDropped;
  }

  return {
    messages: keptNewestFirst.reverse().flat(),
    tokens,
    turnsKept: keptNewestFirst.length,
    toolExchangesKept,
    incompleteExchangesDropped,
    slimTurns,
  };
}

function isFullFormAvailable(forms: TurnForms): boolean {
  return forms.full !== null;
}

function priceOf(messages: readonly Message[], estimate: TokenEstimator): number {
  return sum(messages.map((message) => estimateMessageTokens(message, estimate)));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
