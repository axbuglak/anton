export type ProviderErrorKind =
  | "auth"
  | "rate-limit"
  | "timeout"
  | "invalid-request"
  | "unavailable"
  | "malformed-response"
  | "cancelled";

export interface ProviderErrorOptions {
  readonly cause?: unknown;
}

/**
 * Base of the normalized provider failures. Adapters map every vendor failure onto one subclass.
 *
 * Messages must never contain secrets or prompt text: upstream error bodies can echo both, so an
 * adapter writes its own short message and keeps the upstream body out of it.
 */
export abstract class ProviderError extends Error {
  abstract readonly kind: ProviderErrorKind;
  /** True when repeating the same request can succeed. */
  abstract readonly retryable: boolean;

  constructor(message: string, options: ProviderErrorOptions = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class AuthError extends ProviderError {
  readonly kind = "auth";
  readonly retryable = false;
}

export interface RateLimitErrorOptions extends ProviderErrorOptions {
  /** From the provider's retry-after hint, when it sent one. */
  readonly retryAfterMs?: number;
}

export class RateLimitError extends ProviderError {
  readonly kind = "rate-limit";
  readonly retryable = true;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: RateLimitErrorOptions = {}) {
    super(message, options);
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class TimeoutError extends ProviderError {
  readonly kind = "timeout";
  readonly retryable = true;
}

export class InvalidRequestError extends ProviderError {
  readonly kind = "invalid-request";
  readonly retryable = false;
}

export class UnavailableError extends ProviderError {
  readonly kind = "unavailable";
  readonly retryable = true;
}

export class MalformedResponseError extends ProviderError {
  readonly kind = "malformed-response";
  readonly retryable = false;
}

export class CancelledError extends ProviderError {
  readonly kind = "cancelled";
  readonly retryable = false;
}
