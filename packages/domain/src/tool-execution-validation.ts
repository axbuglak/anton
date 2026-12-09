import { RepositoryError } from "./repository-errors.js";
import type { NewTerminalToolExecution, NewToolExecution } from "./tool-execution-repository.js";
import type { ToolExecutionFinish } from "./tool-execution-repository.js";
import { TOOL_FAILURE_CODES, TOOL_REJECTION_REASONS } from "./tool-execution.js";
import { isConsistentPolicyOutcome } from "./tool-policy.js";

// Callers can cross a JS boundary, so every check below treats its input as unknown.
// A mistake is `invalid_tool_execution` with a fixed text, never a raw SQLite constraint
// error and never an echo of the offending value.

const EXECUTION_ID_PATTERN = /^exec_[A-Za-z0-9]{1,64}$/;
const RUN_ID_PATTERN = /^run_[A-Za-z0-9]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_:.-]+$/;
// Lowercase hex only, so one hash has one spelling (the table repeats this rule).
const ARGUMENTS_HASH_PATTERN = /^[0-9a-f]{64}$/;
// Tool IDs are dotted lowercase segments (the registry owns the exact grammar).
const TOOL_ID_PATTERN = /^[a-z][a-z0-9_.]*$/;

/** Longest idempotency key a row stores. The key is `${runId}:${callOrdinal}`. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 100;
/** Longest tool ID a row stores (the wire limit of tool names). */
export const MAX_STORED_TOOL_ID_LENGTH = 64;
export const ARGUMENTS_HASH_LENGTH = 64;

// Allowed own keys per finish status: a field that belongs to another status is a mistake.
// A Map, not an object: a status such as "constructor" must not find an inherited member.
const FINISH_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ["succeeded", ["status", "resultChars", "truncated"]],
  ["failed", ["status", "code"]],
  ["timed_out", ["status"]],
  ["cancelled", ["status"]],
]);
const TERMINAL_OUTCOME_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ["rejected", ["status", "reason"]],
  ["cancelled", ["status"]],
]);

type Loose = Readonly<Record<string, unknown>> | null | undefined;

function reject(): never {
  throw new RepositoryError("invalid_tool_execution");
}

function isMatchingText(value: unknown, pattern: RegExp, maxLength: number): boolean {
  return typeof value === "string" && value.length <= maxLength && pattern.test(value);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function assertValidIdentity(candidate: Loose): void {
  if (
    !isObject(candidate) ||
    !isMatchingText(candidate["id"], EXECUTION_ID_PATTERN, Infinity) ||
    !isMatchingText(candidate["runId"], RUN_ID_PATTERN, Infinity) ||
    !isMatchingText(
      candidate["idempotencyKey"],
      IDEMPOTENCY_KEY_PATTERN,
      MAX_IDEMPOTENCY_KEY_LENGTH,
    )
  ) {
    reject();
  }
}

function isToolId(value: unknown): boolean {
  return isMatchingText(value, TOOL_ID_PATTERN, MAX_STORED_TOOL_ID_LENGTH);
}

function isArgumentsHash(value: unknown): boolean {
  return isMatchingText(value, ARGUMENTS_HASH_PATTERN, ARGUMENTS_HASH_LENGTH);
}

/** An absent policy is fine. A present one is exactly `{ decision, reason }` from the closed lists. */
function assertValidPolicy(candidate: Loose, allowedDecisions: readonly string[]): void {
  const policy = candidate?.["policy"];
  if (policy === undefined) return;
  if (
    !isObject(policy) ||
    !hasOnlyKeys(policy, ["decision", "reason"]) ||
    !isConsistentPolicyOutcome(policy["decision"], policy["reason"]) ||
    !allowedDecisions.includes(policy["decision"] as string)
  ) {
    reject();
  }
}

/** Throws `invalid_tool_execution` when the ids, key, tool ID or hash of a started call are not storable. */
export function assertValidNewToolExecution(input: NewToolExecution): void {
  const candidate = input as unknown as Loose;
  assertValidIdentity(candidate);
  if (!isToolId(candidate?.["toolId"]) || !isArgumentsHash(candidate?.["argumentsHash"])) {
    reject();
  }
  // A call that starts running was allowed: nothing else may be recorded for it.
  assertValidPolicy(candidate, ["allow"]);
}

function assertValidTerminalOutcome(outcome: unknown): asserts outcome is Loose & object {
  if (!isObject(outcome)) {
    reject();
  }
  const status = outcome["status"];
  const allowed = typeof status === "string" ? TERMINAL_OUTCOME_KEYS.get(status) : undefined;
  if (allowed === undefined || !hasOnlyKeys(outcome, allowed)) {
    reject();
  }
}

/**
 * The first check of `recordTerminal`. A rejected call may lack a hash (its arguments were
 * never validated). A call without a tool ID must be rejected as `unknown_tool`. A cancelled
 * call did pass validation, so it needs the tool ID and the hash.
 */
export function assertValidNewTerminalToolExecution(input: NewTerminalToolExecution): void {
  const candidate = input as unknown as Loose;
  assertValidIdentity(candidate);
  const outcome = candidate?.["outcome"];
  assertValidTerminalOutcome(outcome);
  // A `deny` or `require_approval` call is rejected; a cancelled one may have been allowed.
  assertValidPolicy(
    candidate,
    outcome["status"] === "rejected" ? ["allow", "deny", "require_approval"] : ["allow"],
  );
  const toolId = candidate?.["toolId"];
  const argumentsHash = candidate?.["argumentsHash"];
  if (outcome["status"] === "cancelled") {
    if (!isToolId(toolId) || !isArgumentsHash(argumentsHash)) {
      reject();
    }
    return;
  }
  if (!TOOL_REJECTION_REASONS.includes(outcome["reason"] as never)) {
    reject();
  }
  // Without a tool ID there is nothing to hash: the table refuses the combination too.
  const fits =
    toolId === null
      ? outcome["reason"] === "unknown_tool" && argumentsHash === null
      : isToolId(toolId) && (argumentsHash === null || isArgumentsHash(argumentsHash));
  if (!fits) {
    reject();
  }
}

function isNonNegativeSafeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The first check of `complete`: a finish that does not fit its status (a negative or
 * fractional `resultChars`, a code that is not a failure code, a field of another status).
 */
export function assertValidToolExecutionFinish(finish: ToolExecutionFinish): void {
  const candidate = finish as unknown as Loose;
  if (!isObject(candidate)) {
    reject();
  }
  const status = candidate["status"];
  const allowed = typeof status === "string" ? FINISH_KEYS.get(status) : undefined;
  if (allowed === undefined || !hasOnlyKeys(candidate, allowed)) {
    reject();
  }
  if (status === "succeeded") {
    if (
      !isNonNegativeSafeInteger(candidate["resultChars"]) ||
      typeof candidate["truncated"] !== "boolean"
    ) {
      reject();
    }
    return;
  }
  if (status === "failed" && !TOOL_FAILURE_CODES.includes(candidate["code"] as never)) {
    reject();
  }
}
