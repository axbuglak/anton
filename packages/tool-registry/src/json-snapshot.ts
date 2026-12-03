import type { JsonObject, JsonValue } from "@anton/domain";
import {
  MAX_INPUT_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_KEY_LENGTH,
  MAX_SCHEMA_STRING_LENGTH,
} from "./limits.js";
import { hasForbiddenCharacter } from "./text-safety.js";

export interface SnapshotLimits {
  readonly maxDepth: number;
  /** Every value, key position and array slot counts as one node. */
  readonly maxNodes: number;
  /** Sum of all string value and key lengths. */
  readonly maxTotalChars: number;
  /** Per string value and per key. Absent means only maxTotalChars applies. */
  readonly maxStringLength?: number;
  readonly maxKeyLength?: number;
  /** Reject control, bidi and other invisible characters in strings and keys. */
  readonly rejectHiddenText: boolean;
}

export type SnapshotFailure = "not_json" | "too_large";

export type Snapshot<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: SnapshotFailure };

const NOT_JSON: Snapshot<never> = { ok: false, reason: "not_json" };
const TOO_LARGE: Snapshot<never> = { ok: false, reason: "too_large" };

/** Thrown inside the walk only. Never leaves this module. */
class SnapshotRejection extends Error {
  constructor(readonly reason: SnapshotFailure) {
    super(reason);
  }
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Copies untrusted data into plain JSON in ONE pass and returns the copy, so a check and the use
 * of the data always see the same values. Nothing re-reads the original afterwards. This avoids
 * the check-then-stringify gap: a getter that answers differently on a second read, or a
 * `toJSON` method that swaps the value, can never change what was checked. `toJSON` is never
 * called, accessors are read exactly once, and holes in arrays are rejected.
 *
 * Fails closed with a reason and never throws (a hostile proxy or getter becomes `not_json`).
 * Recursion is bounded by `maxDepth`, work by `maxNodes`, so cycles and fan-out are cheap.
 */
export function snapshotJson(root: unknown, limits: SnapshotLimits): Snapshot<JsonValue> {
  try {
    return { ok: true, value: copyAt(root, 1, limits, createBudget(limits)) };
  } catch (error) {
    if (error instanceof SnapshotRejection)
      return error.reason === "too_large" ? TOO_LARGE : NOT_JSON;
    return NOT_JSON;
  }
}

interface Budget {
  nodes: number;
  chars: number;
}

function createBudget(limits: SnapshotLimits): Budget {
  return { nodes: limits.maxNodes, chars: limits.maxTotalChars };
}

function spendNodes(budget: Budget, count: number): void {
  budget.nodes -= count;
  if (budget.nodes < 0) throw new SnapshotRejection("too_large");
}

function checkText(
  text: string,
  maxLength: number | undefined,
  limits: SnapshotLimits,
  budget: Budget,
): void {
  budget.chars -= text.length;
  if (budget.chars < 0) throw new SnapshotRejection("too_large");
  if (maxLength !== undefined && text.length > maxLength) throw new SnapshotRejection("not_json");
  if (limits.rejectHiddenText && hasForbiddenCharacter(text))
    throw new SnapshotRejection("not_json");
}

function copyAt(value: unknown, depth: number, limits: SnapshotLimits, budget: Budget): JsonValue {
  spendNodes(budget, 1);
  if (depth > limits.maxDepth) throw new SnapshotRejection("not_json");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    checkText(value, limits.maxStringLength, limits, budget);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SnapshotRejection("not_json");
    // JSON has no -0, and a round trip through text would give 0.
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") throw new SnapshotRejection("not_json");
  if (Array.isArray(value)) return copyArray(value, depth, limits, budget);
  if (!isPlainObject(value)) throw new SnapshotRejection("not_json");
  return copyObject(value, depth, limits, budget);
}

function copyArray(
  source: unknown[],
  depth: number,
  limits: SnapshotLimits,
  budget: Budget,
): JsonValue[] {
  // The length is checked before any slot is visited: `new Array(2 ** 27)` costs nothing.
  const length = source.length;
  if (length > budget.nodes) throw new SnapshotRejection("too_large");
  const copy: JsonValue[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!(index in source)) throw new SnapshotRejection("not_json");
    copy.push(copyAt(source[index], depth + 1, limits, budget));
  }
  return copy;
}

function copyObject(
  source: object,
  depth: number,
  limits: SnapshotLimits,
  budget: Budget,
): JsonObject {
  const copy: Record<string, JsonValue> = {};
  for (const key of Object.keys(source)) {
    spendNodes(budget, 1);
    checkText(key, limits.maxKeyLength, limits, budget);
    const child = copyAt((source as Record<string, unknown>)[key], depth + 1, limits, budget);
    // defineProperty, not assignment: an own key named "__proto__" stays a plain data key.
    Object.defineProperty(copy, key, {
      value: child,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

const INPUT_SCHEMA_LIMITS: SnapshotLimits = {
  maxDepth: MAX_SCHEMA_DEPTH,
  maxNodes: MAX_INPUT_SCHEMA_BYTES,
  maxTotalChars: MAX_INPUT_SCHEMA_BYTES,
  maxStringLength: MAX_SCHEMA_STRING_LENGTH,
  maxKeyLength: MAX_SCHEMA_KEY_LENGTH,
  rejectHiddenText: true,
};

/**
 * The one walker for every input schema (hand-built, MCP, or derived from Zod). Returns a plain
 * JSON object copy within the depth, node, size, string-length and hidden-character limits, or
 * undefined. Callers must use the returned copy and never the original.
 */
export function snapshotInputSchema(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const snapshot = snapshotJson(value, INPUT_SCHEMA_LIMITS);
  if (!snapshot.ok) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot.value)).length;
  return bytes <= MAX_INPUT_SCHEMA_BYTES ? (snapshot.value as JsonObject) : undefined;
}
