import type { Message, StoredMessage, ToolCall } from "@anton/domain";
import { MAX_TOOL_ID_WIRE_LENGTH } from "@anton/tool-registry";

/** A user row and every row up to the next user row. Headless leading rows are not a turn. */
export interface HistoryTurn {
  readonly user: StoredMessage;
  /** Stored order, stored `system` rows already removed. Not yet filtered: see `selectTurnForm`. */
  readonly rest: readonly StoredMessage[];
}

export interface TurnFormOptions {
  /** False when no tools are offered: tool exchanges are then never re-sent. */
  readonly includeToolExchanges: boolean;
  /** Tool-call ids of exchanges already included from newer turns (a collision drops the older). */
  readonly usedCallIds: ReadonlySet<string>;
}

export interface TurnForms {
  /** User, valid exchanges and plain answers. Null when it equals `slim` or exchanges are excluded. */
  readonly full: Message[] | null;
  /** User and plain answers only. */
  readonly slim: Message[];
  /** Exchanges inside `full`: 0 when `full` is null. */
  readonly exchangeCount: number;
  /**
   * Assistant rows with tool calls that cannot be re-sent whole (incomplete, failed, dangling,
   * ill-named, or colliding with `usedCallIds`). Counted whether or not exchanges are included.
   */
  readonly incompleteExchangesDropped: number;
  /** Call ids of the exchanges in `full`, to add to `usedCallIds` once `full` is taken. */
  readonly callIds: readonly string[];
}

// The gateway adapter encodes `.` as `__` and accepts only this shape for history-only names. A
// name outside it would make the whole request unsendable, so its exchange is not re-sent.
const TOOL_NAME_SHAPE = /^[a-z][a-z0-9_.]*$/;

interface Exchange {
  readonly kind: "exchange";
  readonly assistant: StoredMessage;
  readonly toolRows: readonly StoredMessage[];
  readonly calls: readonly ToolCall[];
}

interface PlainAnswer {
  readonly kind: "answer";
  readonly row: StoredMessage;
}

type TurnItem = Exchange | PlainAnswer;

/** Splits ascending rows into turns, dropping leading non-user rows and stored system rows. */
export function segmentTurns(history: readonly StoredMessage[]): HistoryTurn[] {
  const turns: { user: StoredMessage; rest: StoredMessage[] }[] = [];
  for (const row of history) {
    if (row.message.role === "user") {
      turns.push({ user: row, rest: [] });
      continue;
    }
    const current = turns.at(-1);
    if (current !== undefined && row.message.role !== "system") {
      current.rest.push(row);
    }
  }
  return turns;
}

/** Applies the row eligibility and exchange validity rules of the plan to one turn. */
export function selectTurnForm(turn: HistoryTurn, options: TurnFormOptions): TurnForms {
  const items = parseItems(turn.rest);
  const exchanges = items.filter((item): item is Exchange => item.kind === "exchange");
  const validity = exchangeValidity(items, options.usedCallIds);
  const incompleteExchangesDropped = exchanges.filter((exchange) => !validity.get(exchange)).length;

  const slim = [turn.user.message, ...answersOf(items)];
  const includeFull =
    options.includeToolExchanges && exchanges.length > 0 && incompleteExchangesDropped === 0;
  if (!includeFull) {
    return { full: null, slim, exchangeCount: 0, incompleteExchangesDropped, callIds: [] };
  }
  return {
    full: [turn.user.message, ...items.flatMap(messagesOf)],
    slim,
    exchangeCount: exchanges.length,
    incompleteExchangesDropped,
    callIds: exchanges.flatMap((exchange) => exchange.calls.map((call) => call.id)),
  };
}

// Dropped silently: failed, cancelled and streaming rows, empty assistant rows, stray tool rows.
function parseItems(rows: readonly StoredMessage[]): TurnItem[] {
  const items: TurnItem[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index];
    index += 1;
    if (row === undefined || row.message.role !== "assistant") {
      continue;
    }
    if (row.message.toolCalls.length > 0) {
      const toolRows = takeToolRows(rows, index);
      index += toolRows.length;
      items.push({ kind: "exchange", assistant: row, toolRows, calls: row.message.toolCalls });
    } else if (isPlainAnswer(row)) {
      items.push({ kind: "answer", row });
    }
  }
  return items;
}

function takeToolRows(rows: readonly StoredMessage[], start: number): StoredMessage[] {
  const toolRows: StoredMessage[] = [];
  for (let index = start; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined || row.message.role !== "tool") {
      break;
    }
    toolRows.push(row);
  }
  return toolRows;
}

// An empty assistant message is useless context, and some gateways reject it in the history.
function isPlainAnswer(row: StoredMessage): boolean {
  const { message } = row;
  return (
    message.role === "assistant" &&
    row.status === "complete" &&
    message.toolCalls.length === 0 &&
    message.content.some((part) => part.text !== "")
  );
}

/**
 * Walks newest to oldest so that, when two exchanges share a call id, the older one loses (the
 * gateway adapter rejects a history with a repeated id, and the newer exchange is the one the
 * model is more likely to refer back to).
 */
function exchangeValidity(
  items: readonly TurnItem[],
  usedCallIds: ReadonlySet<string>,
): Map<Exchange, boolean> {
  const lastAnswerIndex = items.findLastIndex((item) => item.kind === "answer");
  const reservedIds = new Set(usedCallIds);
  const validity = new Map<Exchange, boolean>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item === undefined || item.kind !== "exchange") {
      continue;
    }
    // A limit stop produces a plain answer, so a finished run always has one. A dangling
    // exchange belongs to a run that was cancelled or interrupted mid-tool.
    const isValid = index < lastAnswerIndex && isWellFormed(item) && !collides(item, reservedIds);
    if (isValid) {
      item.calls.forEach((call) => reservedIds.add(call.id));
    }
    validity.set(item, isValid);
  }
  return validity;
}

function isWellFormed(exchange: Exchange): boolean {
  const { assistant, toolRows, calls } = exchange;
  if (assistant.status !== "complete" || !calls.every(hasSendableName)) {
    return false;
  }
  if (!toolRows.every((row) => row.status === "complete")) {
    return false;
  }
  return hasExactlyOneResultPerCall(calls, toolRows);
}

function hasSendableName(call: ToolCall): boolean {
  return TOOL_NAME_SHAPE.test(call.name) && encodedLength(call.name) <= MAX_TOOL_ID_WIRE_LENGTH;
}

function encodedLength(name: string): number {
  return name.replaceAll(".", "__").length;
}

// Exact set equality: no missing, extra or repeated id on either side.
function hasExactlyOneResultPerCall(
  calls: readonly ToolCall[],
  toolRows: readonly StoredMessage[],
): boolean {
  const callIds = new Set(calls.map((call) => call.id));
  const resultIds = toolRows.map((row) =>
    row.message.role === "tool" ? row.message.toolCallId : "",
  );
  if (callIds.size !== calls.length || resultIds.length !== calls.length) {
    return false;
  }
  return resultIds.every((id) => callIds.has(id)) && new Set(resultIds).size === callIds.size;
}

function collides(exchange: Exchange, reservedIds: ReadonlySet<string>): boolean {
  return exchange.calls.some((call) => reservedIds.has(call.id));
}

function answersOf(items: readonly TurnItem[]): Message[] {
  return items.flatMap((item) => (item.kind === "answer" ? [item.row.message] : []));
}

function messagesOf(item: TurnItem): Message[] {
  if (item.kind === "answer") {
    return [item.row.message];
  }
  return [item.assistant.message, ...item.toolRows.map((row) => row.message)];
}
