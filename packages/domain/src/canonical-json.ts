import type { JsonValue } from "./json.js";
import { MAX_JSON_DEPTH } from "./stored-message.js";

export type CanonicalJsonErrorReason = "not_json" | "too_deep" | "cyclic" | "too_large";

/** Longest canonical text (UTF-16 code units). A bigger value is refused, never truncated. */
export const MAX_CANONICAL_JSON_CHARS = 1_000_000;

// Fixed text: the offending value is never echoed, because it may be model output or personal data.
const FIXED_MESSAGES: Record<CanonicalJsonErrorReason, string> = {
  not_json: "The value is not JSON data.",
  too_deep: "The value is nested too deeply.",
  cyclic: "The value contains a cycle.",
  too_large: "The value is too large.",
};

export class CanonicalJsonError extends Error {
  readonly reason: CanonicalJsonErrorReason;

  constructor(reason: CanonicalJsonErrorReason) {
    super(FIXED_MESSAGES[reason]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.reason = reason;
  }
}

/**
 * One text per JSON value, whatever the key order or whitespace of its source: keys sorted by
 * UTF-16 code unit, no whitespace, numbers as `JSON.stringify` writes them (`-0` becomes `0`).
 * Approval hashes and idempotency checks compare this text, so it must never vary.
 * Throws `CanonicalJsonError` for anything that is not plain JSON data.
 */
export function canonicalJson(value: JsonValue): string {
  const text = write(value, 0, new Set<object>(), { remaining: MAX_CANONICAL_JSON_CHARS });
  if (text.length > MAX_CANONICAL_JSON_CHARS) throw new CanonicalJsonError("too_large");
  return text;
}

// A running budget of output characters. Without it a value that shares sub-objects
// (`v = {l: v, r: v}` 28 times) costs exponential time before the final length check.
interface Budget {
  remaining: number;
}

function spend(budget: Budget, chars: number): void {
  budget.remaining -= chars;
  if (budget.remaining < 0) throw new CanonicalJsonError("too_large");
}

function write(value: unknown, depth: number, ancestors: Set<object>, budget: Budget): string {
  if (value === null) {
    spend(budget, 4);
    return "null";
  }
  switch (typeof value) {
    case "string": {
      // Escaping never shrinks a string, so the raw length is a safe lower bound.
      spend(budget, value.length + 2);
      return JSON.stringify(value);
    }
    case "boolean":
      spend(budget, 5);
      return value ? "true" : "false";
    case "number": {
      const text = writeNumber(value);
      spend(budget, text.length);
      return text;
    }
    case "object":
      return writeContainer(value, depth, ancestors, budget);
    default:
      // undefined, function, symbol, bigint
      throw new CanonicalJsonError("not_json");
  }
}

function writeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new CanonicalJsonError("not_json");
  // JSON.stringify(-0) is already "0"; stated here so the rule survives a refactor.
  return Object.is(value, -0) ? "0" : JSON.stringify(value);
}

function writeContainer(
  value: object,
  depth: number,
  ancestors: Set<object>,
  budget: Budget,
): string {
  if (depth >= MAX_JSON_DEPTH) throw new CanonicalJsonError("too_deep");
  if (ancestors.has(value)) throw new CanonicalJsonError("cyclic");
  spend(budget, 2);
  ancestors.add(value);
  try {
    return Array.isArray(value)
      ? writeArray(value as readonly unknown[], depth, ancestors, budget)
      : writeObject(value, depth, ancestors, budget);
  } finally {
    ancestors.delete(value);
  }
}

function writeArray(
  items: readonly unknown[],
  depth: number,
  ancestors: Set<object>,
  budget: Budget,
): string {
  const length = items.length;
  // Extra own keys (`a.x = 1`), symbols and non-index properties would be dropped silently.
  if (
    Object.getOwnPropertySymbols(items).length > 0 ||
    Object.getOwnPropertyNames(items).length !== length + 1
  ) {
    throw new CanonicalJsonError("not_json");
  }
  const parts: string[] = [];
  for (let index = 0; index < length; index += 1) {
    // One descriptor read per index: a hole is `undefined` and an accessor has no `value`, both
    // refused, so a getter can never answer differently on a second read.
    const descriptor = Object.getOwnPropertyDescriptor(items, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new CanonicalJsonError("not_json");
    }
    spend(budget, 1);
    parts.push(write(descriptor.value, depth + 1, ancestors, budget));
  }
  return `[${parts.join(",")}]`;
}

function writeObject(value: object, depth: number, ancestors: Set<object>, budget: Budget): string {
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError("not_json");
  }
  // Default sort compares UTF-16 code units, which is the order the contract names.
  const keys = Object.keys(value).sort();
  // Symbol keys, non-enumerable keys and accessors would be dropped or would run code that can
  // answer differently on a second read, so each is refused (fail closed).
  if (
    Object.getOwnPropertySymbols(value).length > 0 ||
    Object.getOwnPropertyNames(value).length !== keys.length
  ) {
    throw new CanonicalJsonError("not_json");
  }
  const parts = keys.map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new CanonicalJsonError("not_json");
    }
    spend(budget, key.length + 3);
    return `${JSON.stringify(key)}:${write(descriptor.value, depth + 1, ancestors, budget)}`;
  });
  return `{${parts.join(",")}}`;
}
