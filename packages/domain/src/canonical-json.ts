import type { JsonValue } from "./json.js";
import { MAX_JSON_DEPTH } from "./stored-message.js";

export type CanonicalJsonErrorReason = "not_json" | "too_deep" | "cyclic";

// Fixed text: the offending value is never echoed, because it may be model output or personal data.
const FIXED_MESSAGES: Record<CanonicalJsonErrorReason, string> = {
  not_json: "The value is not JSON data.",
  too_deep: "The value is nested too deeply.",
  cyclic: "The value contains a cycle.",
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
  return write(value, 0, new Set<object>());
}

function write(value: unknown, depth: number, ancestors: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return writeNumber(value);
    case "object":
      return writeContainer(value, depth, ancestors);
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

function writeContainer(value: object, depth: number, ancestors: Set<object>): string {
  if (depth >= MAX_JSON_DEPTH) throw new CanonicalJsonError("too_deep");
  if (ancestors.has(value)) throw new CanonicalJsonError("cyclic");
  ancestors.add(value);
  try {
    return Array.isArray(value)
      ? writeArray(value as readonly unknown[], depth, ancestors)
      : writeObject(value, depth, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

function writeArray(items: readonly unknown[], depth: number, ancestors: Set<object>): string {
  // `Array.from` visits holes as undefined, so a sparse array is rejected, not silently padded.
  const parts = Array.from(items, (item) => write(item, depth + 1, ancestors));
  return `[${parts.join(",")}]`;
}

function writeObject(value: object, depth: number, ancestors: Set<object>): string {
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError("not_json");
  }
  // Default sort compares UTF-16 code units, which is the order the contract names.
  const keys = Object.keys(value).sort();
  const parts = keys.map((key) => {
    const member = (value as Record<string, unknown>)[key];
    return `${JSON.stringify(key)}:${write(member, depth + 1, ancestors)}`;
  });
  return `{${parts.join(",")}}`;
}
