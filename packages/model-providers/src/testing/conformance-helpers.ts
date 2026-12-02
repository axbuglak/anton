import type { AssistantMessage, JsonObject, ToolCall } from "@anton/domain";
import { inspect } from "node:util";
import { expect } from "vitest";
import { z } from "zod";
import type { ModelStreamEvent } from "../contracts/index.js";
import { LEAK_CANARY } from "./scenarios.js";

/** The error a promise rejects with, or `undefined` if it resolved. */
export function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
  return operation.then(
    () => undefined,
    (error: unknown) => error,
  );
}

export async function collect(
  events: AsyncIterable<ModelStreamEvent>,
): Promise<ModelStreamEvent[]> {
  const collected: ModelStreamEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

/** The rule every stream must follow: exactly one terminal event, and it is the last one. */
export function expectSingleTerminalEventLast(
  events: readonly ModelStreamEvent[],
): ModelStreamEvent {
  const terminalIndexes = events.flatMap((event, index) =>
    event.type === "done" || event.type === "error" ? [index] : [],
  );
  expect(terminalIndexes, "a stream ends with exactly one done or error event").toEqual([
    events.length - 1,
  ]);
  return events[events.length - 1] as ModelStreamEvent;
}

/** A failed stream must say so: it ends with an error event, and the error is returned. */
export function expectStreamFailure(events: readonly ModelStreamEvent[]) {
  const last = expectSingleTerminalEventLast(events);
  expect(last.type, "a failed stream must end with an error event, not stop silently").toBe(
    "error",
  );
  return last.type === "error" ? last.error : undefined;
}

/** An error must not repeat a secret, neither in its message nor in the cause a log serializer prints. */
export function expectNoLeak(error: Error, secret: string = LEAK_CANARY): void {
  expect(error.message, "error messages must not repeat the upstream body").not.toContain(secret);
  expect(inspect(error.cause), "error causes must not repeat the upstream body").not.toContain(
    secret,
  );
}

export function textOf(events: readonly ModelStreamEvent[]): string {
  return events.map((event) => (event.type === "text-delta" ? event.text : "")).join("");
}

/** The tool-call events of a stream, in order, for the call with this ID. */
export function eventsOfToolCall(events: readonly ModelStreamEvent[], toolCallId: string) {
  return events.filter(
    (event) =>
      (event.type === "tool-call-delta" && event.toolCallId === toolCallId) ||
      (event.type === "tool-call-complete" && event.toolCall.id === toolCallId),
  );
}

/**
 * One streamed call must be well formed: its fragments add up to its arguments, it completes
 * exactly once, and only after its last fragment, or a consumer would act on partial input.
 */
export function expectWellFormedStreamedCall(
  events: readonly ModelStreamEvent[],
  toolCall: ToolCall,
): void {
  expect(
    reassembledArguments(events, toolCall),
    `the fragments of ${toolCall.id} must add up to its arguments`,
  ).toEqual(toolCall.arguments);

  const callEvents = eventsOfToolCall(events, toolCall.id);
  const completions = callEvents.filter((event) => event.type === "tool-call-complete");
  expect(completions, `${toolCall.id} must complete exactly once`).toEqual([
    { type: "tool-call-complete", toolCall },
  ]);
  expect(callEvents.at(-1)?.type, `${toolCall.id} must complete after its last fragment`).toBe(
    "tool-call-complete",
  );
}

/** The fragments of one call joined in arrival order, parsed as the JSON object they must form. */
export function reassembledArguments(
  events: readonly ModelStreamEvent[],
  toolCall: Pick<ToolCall, "id">,
): unknown {
  const joined = eventsOfToolCall(events, toolCall.id)
    .map((event) => (event.type === "tool-call-delta" ? event.argumentsDelta : ""))
    .join("");
  try {
    return JSON.parse(joined);
  } catch (cause) {
    throw new Error(
      `the argument fragments of ${toolCall.id} do not form JSON: ${JSON.stringify(joined)}`,
      { cause },
    );
  }
}

export function textOfMessage(message: AssistantMessage): string {
  return message.content.map((part) => part.text).join("");
}

/**
 * Checks untrusted model output (tool arguments, structured JSON) against the JSON Schema the
 * request offered. Zod reads the schema, so no validator dependency is added.
 */
export function matchesJsonSchema(schema: JsonObject, value: unknown): boolean {
  const validator = z.fromJSONSchema(schema);
  return validator.safeParse(value).success;
}
