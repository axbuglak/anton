import type { RunError, RunErrorCode } from "@anton/domain";
import type { Assert, MutuallyAssignable } from "./type-assertions.js";

export const RUN_ERROR_CODES = [
  "auth",
  "rate-limit",
  "timeout",
  "invalid-request",
  "unavailable",
  "malformed-response",
  "internal",
] as const;

// Fails to compile when the tuple and the domain union drift apart, in either direction.
export type RunErrorCodesMatchDomain = Assert<
  MutuallyAssignable<(typeof RUN_ERROR_CODES)[number], RunErrorCode>
>;

// Sent to clients, so these never name a provider, a key or the upstream error text.
export const SAFE_RUN_ERROR_MESSAGES: Record<RunErrorCode, string> = {
  auth: "The assistant could not authenticate with its model service.",
  "rate-limit": "The model service is busy. Try again in a moment.",
  timeout: "The model service took too long to answer.",
  "invalid-request": "The request could not be processed.",
  unavailable: "The model service is not available right now.",
  "malformed-response": "The model service sent an answer that could not be read.",
  internal: "Something went wrong while answering.",
};

export function safeRunError(code: RunErrorCode, retryable: boolean): RunError {
  return { code, message: SAFE_RUN_ERROR_MESSAGES[code], retryable };
}
