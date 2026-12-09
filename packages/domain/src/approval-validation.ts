import {
  MAX_APPROVAL_SUMMARY_CHARS,
  MAX_APPROVAL_TTL_MS,
  isApprovalActor,
  isApprovalDecision,
} from "./approval.js";
import type { ConsumeApprovalInput, NewApproval } from "./approval-repository.js";
import { RepositoryError } from "./repository-errors.js";
import { PERMISSIONS } from "./tool-policy.js";
import { ARGUMENTS_HASH_LENGTH, MAX_STORED_TOOL_ID_LENGTH } from "./tool-execution-validation.js";

// Callers can cross a JS boundary, so every check treats its input as unknown. A mistake is
// `invalid_approval` with a fixed text, never a raw SQLite error and never an echo of the value.

const APPROVAL_ID_PATTERN = /^apr_[A-Za-z0-9]{1,64}$/;
const RUN_ID_PATTERN = /^run_[A-Za-z0-9]{1,64}$/;
const EXECUTION_ID_PATTERN = /^exec_[A-Za-z0-9]{1,64}$/;
const TOOL_ID_PATTERN = /^[a-z][a-z0-9_.]*$/;
const ARGUMENTS_HASH_PATTERN = /^[0-9a-f]{64}$/;
// Control, format (bidi, zero width), private-use, line and paragraph separators, surrogates.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/u;

function reject(): never {
  throw new RepositoryError("invalid_approval");
}

export function isApprovalId(value: unknown): value is string {
  return typeof value === "string" && APPROVAL_ID_PATTERN.test(value);
}

export function assertApprovalId(value: unknown): asserts value is string {
  if (!isApprovalId(value)) reject();
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

/** True for text that is safe to show and to store: no control, format or private-use characters. */
export function isSafeApprovalText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !UNSAFE_TEXT.test(value)
  );
}

function isSortedUniquePermissions(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const names = value as readonly unknown[];
  return names.every(
    (name, index) =>
      typeof name === "string" &&
      (PERMISSIONS as readonly string[]).includes(name) &&
      (index === 0 || String(names[index - 1]) < name),
  );
}

export function assertValidNewApproval(input: NewApproval, nowMs: number): void {
  const candidate = input as unknown as Readonly<Record<string, unknown>> | null | undefined;
  if (typeof candidate !== "object" || candidate === null) reject();
  const expiresAt = candidate["expiresAt"];
  if (
    !isApprovalId(candidate["id"]) ||
    typeof candidate["runId"] !== "string" ||
    !RUN_ID_PATTERN.test(candidate["runId"]) ||
    typeof candidate["toolId"] !== "string" ||
    candidate["toolId"].length > MAX_STORED_TOOL_ID_LENGTH ||
    !TOOL_ID_PATTERN.test(candidate["toolId"]) ||
    !isSortedUniquePermissions(candidate["toolPermissions"]) ||
    typeof candidate["argumentsHash"] !== "string" ||
    candidate["argumentsHash"].length !== ARGUMENTS_HASH_LENGTH ||
    !ARGUMENTS_HASH_PATTERN.test(candidate["argumentsHash"]) ||
    !isSafeApprovalText(candidate["summary"], MAX_APPROVAL_SUMMARY_CHARS) ||
    !isIsoTimestamp(expiresAt)
  ) {
    reject();
  }
  const expiresMs = new Date(expiresAt).getTime();
  if (expiresMs <= nowMs || expiresMs - nowMs > MAX_APPROVAL_TTL_MS) reject();
}

export function assertValidDecision(decision: unknown, actor: unknown): void {
  if (!isApprovalDecision(decision) || !isApprovalActor(actor)) reject();
}

export function assertValidConsumeInput(input: ConsumeApprovalInput): void {
  const candidate = input as unknown as Readonly<Record<string, unknown>> | null | undefined;
  if (typeof candidate !== "object" || candidate === null) reject();
  const execution = candidate["execution"] as Readonly<Record<string, unknown>> | null | undefined;
  if (
    !isApprovalId(candidate["approvalId"]) ||
    typeof candidate["toolId"] !== "string" ||
    !TOOL_ID_PATTERN.test(candidate["toolId"]) ||
    typeof candidate["argumentsHash"] !== "string" ||
    !ARGUMENTS_HASH_PATTERN.test(candidate["argumentsHash"]) ||
    typeof execution !== "object" ||
    execution === null ||
    typeof execution["id"] !== "string" ||
    !EXECUTION_ID_PATTERN.test(execution["id"])
  ) {
    reject();
  }
}

export function assertValidRunId(runId: unknown): void {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) reject();
}

export function assertValidLookup(runId: unknown, toolId: unknown, argumentsHash: unknown): void {
  assertValidRunId(runId);
  if (typeof toolId !== "string" || !TOOL_ID_PATTERN.test(toolId)) reject();
  if (typeof argumentsHash !== "string" || !ARGUMENTS_HASH_PATTERN.test(argumentsHash)) reject();
}
