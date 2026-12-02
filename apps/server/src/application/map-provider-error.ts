import type { RunError, RunErrorCode } from "@anton/domain";
import { ProviderError, type ProviderErrorKind } from "@anton/model-providers";
import { safeRunError } from "@anton/shared";

// Typed without "cancelled" (a cancelled run is not a failure) so a new kind fails compilation here.
const CODE_BY_KIND: Record<Exclude<ProviderErrorKind, "cancelled">, RunErrorCode> = {
  auth: "auth",
  "rate-limit": "rate-limit",
  timeout: "timeout",
  "invalid-request": "invalid-request",
  unavailable: "unavailable",
  "malformed-response": "malformed-response",
};

/**
 * Maps any failure to a client-safe `RunError`, built only through `safeRunError`: the error's
 * message, cause and stack can quote prompts or keys, so they are never read. A non-ProviderError,
 * a cancelled error, an UnsupportedCapabilityError or an unknown kind becomes `internal`, not retryable.
 */
export function toRunError(error: unknown): RunError {
  if (!(error instanceof ProviderError) || error.kind === "cancelled") {
    return safeRunError("internal", false);
  }
  const code = codeOf(error.kind);
  return code === undefined ? safeRunError("internal", false) : safeRunError(code, error.retryable);
}

// An adapter can set a kind this build does not know, so the lookup can miss at runtime.
function codeOf(kind: ProviderErrorKind): RunErrorCode | undefined {
  return Object.hasOwn(CODE_BY_KIND, kind)
    ? CODE_BY_KIND[kind as keyof typeof CODE_BY_KIND]
    : undefined;
}
