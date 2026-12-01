import {
  AuthError,
  InvalidRequestError,
  MalformedResponseError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
} from "../../contracts/index.js";
import type { ProviderError } from "../../contracts/index.js";

export interface HeaderReader {
  get(name: string): string | null;
}

const RETRY_AFTER_HEADER = "retry-after";
const MS_PER_SECOND = 1000;
// RFC 9110 delta-seconds, relaxed to allow decimals. An HTTP-date is deliberately not supported.
const DELTA_SECONDS_PATTERN = /^\d+(\.\d+)?$/;

const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const FIRST_SERVER_ERROR = 500;
const LAST_SERVER_ERROR = 599;
const FIRST_CLIENT_ERROR = 400;
const LAST_CLIENT_ERROR = 499;
const AUTH_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/**
 * Maps a failed HTTP status to a canonical error.
 *
 * Takes no response body on purpose: LiteLLM error bodies echo a masked form of the API key, and
 * a function that never receives the body cannot leak it into a message or `cause`. Messages are
 * fixed strings built from the status code only.
 *
 * Observed against the real gateway (ADR-0007): 400, 401, 403. UNOBSERVED, mapped by standard
 * behavior: 408, 413, 422, 429 and the 5xx range.
 */
export function mapHttpFailure(status: number, headers: HeaderReader): ProviderError {
  const message = `Gateway returned HTTP ${String(status)}`;

  if (AUTH_STATUSES.has(status)) {
    return new AuthError(message);
  }
  if (status === HTTP_REQUEST_TIMEOUT) {
    return new TimeoutError(message);
  }
  if (status === HTTP_TOO_MANY_REQUESTS) {
    const retryAfterMs = parseRetryAfterMs(headers.get(RETRY_AFTER_HEADER));
    return retryAfterMs === undefined
      ? new RateLimitError(message)
      : new RateLimitError(message, { retryAfterMs });
  }
  if (status >= FIRST_CLIENT_ERROR && status <= LAST_CLIENT_ERROR) {
    return new InvalidRequestError(message);
  }
  if (status >= FIRST_SERVER_ERROR && status <= LAST_SERVER_ERROR) {
    return new UnavailableError(message);
  }
  return new MalformedResponseError(message);
}

/** Parses `Retry-After` given as delta-seconds. Anything else, including an HTTP-date, is ignored. */
export function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!DELTA_SECONDS_PATTERN.test(trimmed)) {
    return undefined;
  }
  return Math.round(Number(trimmed) * MS_PER_SECOND);
}
