import type { RunErrorCode } from "./events.js";
import { RepositoryError } from "./repository-errors.js";
import type { NewRun, RunChange } from "./run.js";
import { RUN_TRANSITION_REASONS, isRunStatus, isTerminalRunStatus } from "./run.js";

// Callers can cross a JS boundary, so every check below treats its input as unknown.
// A mistake is `invalid_run` with a fixed text, never a raw SQLite constraint error.

const RUN_ID_PATTERN = /^run_[A-Za-z0-9]{1,64}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]{1,64}$/;
/** Longest provider or model id a run stores. Config checks the model id against it at startup. */
export const MAX_RUN_LABEL_LENGTH = 200;
const FINISH_REASONS: readonly unknown[] = ["stop", "length"];

// A Record forces this list to name every code: a new `RunErrorCode` fails to compile here.
const RUN_ERROR_CODE_FLAGS: Record<RunErrorCode, true> = {
  auth: true,
  "rate-limit": true,
  timeout: true,
  "invalid-request": true,
  unavailable: true,
  "malformed-response": true,
  internal: true,
};

/** The runtime list of `RunErrorCode`, for storage schemas that cannot read a type. */
export const RUN_ERROR_CODE_VALUES = Object.keys(RUN_ERROR_CODE_FLAGS) as [
  RunErrorCode,
  ...RunErrorCode[],
];

type Loose = Readonly<Record<string, unknown>> | null | undefined;

function reject(): never {
  throw new RepositoryError("invalid_run");
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_RUN_LABEL_LENGTH;
}

function isNonNegativeSafeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Throws `invalid_run` when the id shape, provider or model is not storable. */
export function assertValidNewRun(input: NewRun): void {
  const candidate = input as unknown as Loose;
  if (
    typeof candidate?.["id"] !== "string" ||
    !RUN_ID_PATTERN.test(candidate["id"]) ||
    typeof candidate["conversationId"] !== "string" ||
    !isLabel(candidate["providerId"]) ||
    !(candidate["modelId"] === null || isLabel(candidate["modelId"]))
  ) {
    reject();
  }
}

function assertValidError(error: unknown): void {
  const candidate = error as Loose;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !Object.hasOwn(RUN_ERROR_CODE_FLAGS, String(candidate["code"])) ||
    typeof candidate["retryable"] !== "boolean"
  ) {
    reject();
  }
}

function assertValidUsage(usage: unknown): void {
  const candidate = usage as Loose;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !isNonNegativeSafeInteger(candidate["inputTokens"]) ||
    !isNonNegativeSafeInteger(candidate["outputTokens"])
  ) {
    reject();
  }
  const cost = candidate["costUsd"];
  if (cost !== undefined && !(typeof cost === "number" && Number.isFinite(cost) && cost >= 0)) {
    reject();
  }
}

function assertValidMessageLink(value: unknown): void {
  if (value !== undefined && !(typeof value === "string" && MESSAGE_ID_PATTERN.test(value))) {
    reject();
  }
}

/**
 * The first check of `transition`, shared by every implementation: values only a cast
 * can produce, and fields given with the wrong target status. Whether the move is
 * legal is checked later (`assertRunTransition`), after the run is found.
 */
export function assertValidRunChange(change: RunChange): void {
  const candidate = change as unknown as Loose;
  if (typeof candidate !== "object" || candidate === null) {
    reject();
  }
  const { expected, next, reason, error, finishReason, usage } = candidate;
  if (
    !isRunStatus(expected) ||
    !isRunStatus(next) ||
    !RUN_TRANSITION_REASONS.includes(reason as never)
  ) {
    reject();
  }
  if (next === "failed" && error === undefined) {
    reject();
  }
  if (error !== undefined) {
    if (next !== "failed") {
      reject();
    }
    assertValidError(error);
  }
  if (
    finishReason !== undefined &&
    (next !== "completed" || !FINISH_REASONS.includes(finishReason))
  ) {
    reject();
  }
  // Any run that ends may have spent tokens, so usage is allowed on every terminal status.
  if (usage !== undefined) {
    if (!isTerminalRunStatus(next)) {
      reject();
    }
    assertValidUsage(usage);
  }
  assertValidMessageLink(candidate["userMessageId"]);
  assertValidMessageLink(candidate["assistantMessageId"]);
}
