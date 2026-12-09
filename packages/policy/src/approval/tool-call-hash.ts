import { createHash, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { CanonicalJsonError, canonicalJson, type JsonValue } from "@anton/domain";

/**
 * Domain separation for the hash (ADR-0038). The text hashed is
 * `anton.tool-args.v1 LF toolId LF canonicalJson(args)`. A tool ID cannot contain a line feed
 * (it matches `TOOL_ID_PATTERN`), so no tool ID can be shifted into the arguments or the other
 * way round, and a later format can use a new version prefix. The pipeline in `agent-runtime`
 * computes the same text (ADR-0022); `apps/server` has a test that pins both to one vector.
 */
export const TOOL_CALL_HASH_DOMAIN = "anton.tool-args.v1";

const TOOL_ID_PATTERN = /^[a-z][a-z0-9_.]*$/;
const MAX_TOOL_ID_CHARS = 64;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export class ToolCallHashError extends Error {
  constructor() {
    super("The tool ID is not valid.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
  }
}

const MAX_PROXY_SCAN_NODES = 100_000;

/**
 * A Proxy can answer differently on each read, so what is hashed need not be what runs. Parsed
 * tool input comes from Zod, which builds fresh plain objects, so a Proxy here is a bug or an
 * attack: it is refused (fail closed). Each object is visited once, so shared sub-objects cost
 * nothing, and the scan is bounded.
 */
function assertNoProxy(value: unknown): void {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    if (types.isProxy(current)) throw new CanonicalJsonError("not_json");
    seen.add(current);
    if (seen.size > MAX_PROXY_SCAN_NODES) throw new CanonicalJsonError("too_large");
    for (const key of Object.getOwnPropertyNames(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      // Accessors are refused later by canonicalJson; never call a getter here.
      if (descriptor !== undefined && "value" in descriptor) stack.push(descriptor.value);
    }
  }
}

export function isToolCallHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

/**
 * Lowercase hex SHA-256 binding a tool ID to exact arguments. `input` is the PARSED arguments
 * (the value the tool will run on), never the raw model JSON. Throws `ToolCallHashError` for an
 * invalid tool ID and `CanonicalJsonError` for input that is not plain JSON (fail closed).
 */
export function hashToolCall(toolId: string, input: JsonValue): string {
  if (
    typeof toolId !== "string" ||
    toolId.length > MAX_TOOL_ID_CHARS ||
    !TOOL_ID_PATTERN.test(toolId)
  ) {
    throw new ToolCallHashError();
  }
  assertNoProxy(input);
  return createHash("sha256")
    .update(`${TOOL_CALL_HASH_DOMAIN}\n${toolId}\n${canonicalJson(input)}`, "utf8")
    .digest("hex");
}

/**
 * Constant-time comparison of two hashes. Both must be lowercase hex SHA-256: anything else
 * (wrong length, odd characters, not a string) is a plain `false`, so the compare never throws
 * and never runs on buffers of different sizes.
 */
export function toolCallHashesEqual(first: unknown, second: unknown): boolean {
  if (!isToolCallHash(first) || !isToolCallHash(second)) return false;
  return timingSafeEqual(Buffer.from(first, "hex"), Buffer.from(second, "hex"));
}
