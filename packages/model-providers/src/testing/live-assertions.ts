import type { ToolCall } from "@anton/domain";
import { inspect } from "node:util";
import type { ModelStreamEvent } from "../contracts/index.js";

/**
 * Assertions for live runs. A live failure is printed to a terminal and may be pasted into a
 * ticket, and the values under test are model output (text, tool call IDs, arguments). So these
 * throw fixed texts that carry lengths, counts and kinds only. `expect(...)` is not used here
 * because the runner prints the received value of a failed matcher.
 */
export class LiveCheckFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveCheckFailure";
  }
}

export function requireThat(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new LiveCheckFailure(message);
  }
}

/** The one terminal event of a stream, which must be the last one. */
export function requireTerminalEventLast(events: readonly ModelStreamEvent[]): ModelStreamEvent {
  const terminalCount = events.filter(
    (event) => event.type === "done" || event.type === "error",
  ).length;
  const last = events.at(-1);
  requireThat(
    terminalCount === 1 && (last?.type === "done" || last?.type === "error"),
    `a stream ends with exactly one done or error event (found ${String(terminalCount)} among ${String(events.length)} events)`,
  );
  return last;
}

/** The error a failed stream ends with. A stream that stops silently is itself a failure. */
export function requireStreamError(events: readonly ModelStreamEvent[]): Error {
  const last = requireTerminalEventLast(events);
  requireThat(last.type === "error", "a failed stream must end with an error event");
  return last.error;
}

/** The error a promise rejects with. A request that succeeded is the failure here. */
export async function requireRejection(operation: Promise<unknown>): Promise<Error> {
  const outcome = await operation.then(
    () => undefined,
    (error: unknown) => error,
  );
  requireThat(outcome instanceof Error, "the request was expected to fail, but it succeeded");
  return outcome;
}

/** Checks the kind of an error without printing the error, which a runner would dump in full. */
export function requireErrorOfType(
  error: Error,
  type: abstract new (...args: never[]) => Error,
  description: string,
): void {
  requireThat(error instanceof type, `${description} (got kind: ${errorKindOf(error)})`);
}

function errorKindOf(error: Error): string {
  const kind = (error as { kind?: unknown }).kind;
  return typeof kind === "string" ? kind : error.name;
}

export function requireNoSecret(error: Error, secret: string): void {
  requireThat(!error.message.includes(secret), "an error message must not repeat the key");
  requireThat(!inspect(error).includes(secret), "a logged error must not show the key");
}

/** One streamed call: fragments that add up, completed exactly once and after its last fragment. */
export function requireWellFormedStreamedCall(
  events: readonly ModelStreamEvent[],
  call: ToolCall,
  position: number,
): void {
  const label = `streamed tool call #${String(position)}`;
  const callEvents = events.filter(
    (event) =>
      (event.type === "tool-call-delta" && event.toolCallId === call.id) ||
      (event.type === "tool-call-complete" && event.toolCall.id === call.id),
  );
  const fragments = callEvents.flatMap((event) =>
    event.type === "tool-call-delta" ? [event.argumentsDelta] : [],
  );
  const joined = fragments.join("");

  requireThat(
    parsesAsJsonEqualTo(joined, call.arguments),
    `the fragments of ${label} must add up to its arguments (${String(fragments.length)} fragments, ${String(joined.length)} characters)`,
  );
  const completions = callEvents.filter((event) => event.type === "tool-call-complete");
  requireThat(completions.length === 1, `${label} must complete exactly once`);
  requireThat(
    callEvents.at(-1)?.type === "tool-call-complete",
    `${label} must complete after its last fragment`,
  );
}

function parsesAsJsonEqualTo(text: string, expected: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(expected);
  } catch {
    return false;
  }
}
