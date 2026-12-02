import type { JsonObject, ToolCall } from "@anton/domain";
import { MalformedResponseError } from "../../contracts/index.js";
import { isValidWireName } from "./tool-name-mapper.js";
import type { ToolNameTable } from "./tool-name-mapper.js";

export const MAX_TOOL_ARGUMENT_CHARS = 1024 * 1024;
/**
 * Bounds all arguments of one turn together. 32 calls of 1 MiB each would reach 32 MiB, and only the
 * 16 MiB transport cap would stop that; this keeps the bound explicit and well below it.
 */
export const MAX_TOTAL_TOOL_ARGUMENT_CHARS = 4 * 1024 * 1024;
/**
 * Arguments are persisted, hashed and re-serialized on every later turn. A payload nested a few
 * thousand levels deep fits the size cap but overflows the stack of any recursive walk, which would
 * leave the conversation unsendable, so nesting is capped far above what a real tool needs.
 */
export const MAX_TOOL_ARGUMENT_DEPTH = 32;
export const MAX_TOOL_ID_CHARS = 256;
export const MAX_TOOL_NAME_WIRE_CHARS = 256;
/** Bounds how many calls one model turn may carry, for the sync and the stream mapper alike. */
export const MAX_TOOL_CALLS_PER_TURN = 32;

/**
 * Parses the model's JSON-string arguments. They are untrusted input, so every message here is
 * fixed text and never includes the argument text, which may hold secrets or note content.
 */
export function parseToolArguments(text: string): JsonObject {
  if (text.length > MAX_TOOL_ARGUMENT_CHARS) {
    throw new MalformedResponseError("Tool call arguments exceed the size limit");
  }
  // Argument-less tools may arrive as an empty string instead of "{}".
  if (text.trim() === "") {
    return {};
  }

  const parsed = parseJson(text);
  if (!isPlainObject(parsed)) {
    throw new MalformedResponseError("Tool call arguments are not a JSON object");
  }
  assertRepresentable(parsed);
  return parsed;
}

/**
 * Approvals are bound to the canonical hash of the arguments, so the value that is executed must be
 * the value that was hashed and stored. JSON.parse silently changes a number it cannot represent
 * (`9007199254740993` becomes `...992`, `1e999` becomes Infinity, which serializes as null), so such
 * numbers are rejected instead of being altered. Iterative on purpose: the depth is not yet bounded
 * while the walk runs, and a recursive walk would overflow the stack on hostile input.
 */
function assertRepresentable(root: JsonObject): void {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 1 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, depth } = next;
    if (typeof value === "number") {
      assertRepresentableNumber(value);
      continue;
    }
    if (typeof value !== "object" || value === null) {
      continue;
    }
    if (depth > MAX_TOOL_ARGUMENT_DEPTH) {
      throw new MalformedResponseError("Tool call arguments are nested too deeply");
    }
    for (const child of Object.values(value)) {
      pending.push({ value: child, depth: depth + 1 });
    }
  }
}

function assertRepresentableNumber(value: number): void {
  if (!Number.isFinite(value)) {
    throw new MalformedResponseError("Tool call arguments contain a number that is not finite");
  }
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new MalformedResponseError("Tool call arguments contain an integer that is too large");
  }
}

/** Shared by the sync and the stream mapper so both validate a tool call the same way. */
export function buildToolCall(
  id: string,
  wireName: string,
  argumentsText: string,
  table: ToolNameTable,
): ToolCall {
  if (id === "" || id.length > MAX_TOOL_ID_CHARS) {
    throw new MalformedResponseError("Tool call has an empty or oversized id");
  }
  if (wireName === "" || wireName.length > MAX_TOOL_NAME_WIRE_CHARS) {
    throw new MalformedResponseError("Tool call has an empty or oversized name");
  }
  // A name that is not offered is still surfaced for the runtime to reject, but only if it could be
  // sent back later: the runtime stores it in the history, and a name the adapter refuses to encode
  // would make every following request of the conversation fail.
  if (!table.isOfferedWireName(wireName) && !isValidWireName(wireName)) {
    throw new MalformedResponseError(
      "Tool call has a name outside the allowed characters or length",
    );
  }
  return { id, name: table.fromWire(wireName), arguments: parseToolArguments(argumentsText) };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The SyntaxError message can quote the offending text, so it is dropped on purpose.
    throw new MalformedResponseError("Tool call arguments are not valid JSON");
  }
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
