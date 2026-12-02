/** Bounded retry for transient failures (rate limit, unavailable). Timeouts are never retried. */
export interface RetryPolicy {
  /** Extra attempts after the first one. 0 disables retry. */
  readonly maxRetries: number;
  /** Upper bound of the first backoff window. It doubles on each retry. */
  readonly baseDelayMs: number;
  /** Cap of the backoff window. */
  readonly maxDelayMs: number;
  /** A `Retry-After` hint above this is not waited out: the caller decides what to do. */
  readonly maxRetryAfterMs: number;
}

/**
 * Settings of the IBM gateway adapter, already validated by the caller (`apps/server` reads
 * `IBM_GATEWAY_*` through the P0-02 config schema).
 */
export interface IbmGatewayConfig {
  /** From `IBM_GATEWAY_BASE_URL`. */
  readonly baseUrl: string;
  /** From `IBM_GATEWAY_API_KEY`. Never log it or put it in an error. */
  readonly apiKey: string;
  /** From `IBM_GATEWAY_MODEL`, for example `claude-sonnet-5-5`. */
  readonly model: string;
  /**
   * From `IBM_GATEWAY_TIMEOUT_MS`. For `generate` it is the total deadline of one attempt,
   * including reading the body. For `stream` it is both the time to the first byte and the idle
   * limit between chunks (a comment line counts as activity, and the limit is paused while the
   * consumer holds an event). A stream is bounded by four limits: this idle limit, the total
   * limit `maxStreamDurationMs`, the response byte cap, and the caller's abort. This is what the
   * conformance suite calls `requestTimeoutMs`.
   */
  readonly timeoutMs: number;
  /**
   * Total duration of one stream attempt, from the request to the end. The idle limit alone would
   * let a gateway that sends a keep-alive every `timeoutMs - 1` ms hold a stream open forever.
   * Defaults to `DEFAULT_MAX_STREAM_DURATION_MS`. Streams only: `generate` already has a total
   * deadline in `timeoutMs`.
   */
  readonly maxStreamDurationMs?: number;
  readonly retry: RetryPolicy;
}

export const DEFAULT_TIMEOUT_MS = 60_000;

/** Generous for a long answer, short enough that a keep-alive-only stream cannot linger. */
export const DEFAULT_MAX_STREAM_DURATION_MS = 10 * 60 * 1000;

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  maxRetryAfterMs: 10_000,
};

/** Visible ASCII only: anything else (a newline, a space) makes `fetch` reject the header value. */
const API_KEY_PATTERN = /^[\x21-\x7E]+$/;
const BASE_URL_SUFFIX_ADDED_BY_ADAPTER = /\/v1\/*$/;
// A bearer key must not travel in cleartext, so plain http is for this machine only.
// WHATWG URL keeps the brackets of an IPv6 host.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Fixed texts only. Config values may hold credentials, so a problem never quotes one. */
export const BASE_URL_PROBLEMS = {
  notHttpUrl: "must be a valid http or https URL",
  plainHttpOffLoopback: "must use https unless the host is localhost, 127.0.0.1 or ::1",
  hasCredentialsQueryOrFragment: "must not contain credentials, a query or a fragment",
  endsWithVersionPath: "must not end with /v1: the adapter appends /v1/chat/completions",
} as const;

export const API_KEY_PROBLEM = "must contain only printable ASCII characters without spaces";

/** The first rule the base URL breaks, or undefined when it is usable. */
export function findBaseUrlProblem(baseUrl: string): string | undefined {
  const url = URL.parse(baseUrl);
  if (url?.protocol !== "http:" && url?.protocol !== "https:") {
    return BASE_URL_PROBLEMS.notHttpUrl;
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return BASE_URL_PROBLEMS.plainHttpOffLoopback;
  }
  // `fetch` throws on userinfo and echoes the whole URL in its message, so it is refused up front.
  const hasUserInfo = url.username !== "" || url.password !== "";
  if (hasUserInfo || baseUrl.includes("?") || baseUrl.includes("#")) {
    return BASE_URL_PROBLEMS.hasCredentialsQueryOrFragment;
  }
  if (BASE_URL_SUFFIX_ADDED_BY_ADAPTER.test(url.pathname)) {
    return BASE_URL_PROBLEMS.endsWithVersionPath;
  }
  return undefined;
}

export function isValidApiKey(apiKey: string): boolean {
  return API_KEY_PATTERN.test(apiKey);
}

/** The settings are unusable. The message is fixed and names the setting, never its value. */
export class IbmGatewayConfigError extends Error {
  constructor(setting: "baseUrl" | "apiKey", problem: string) {
    super(`Invalid IBM gateway setting ${setting}: ${problem}`);
    this.name = "IbmGatewayConfigError";
  }
}

export function assertValidGatewaySettings(config: IbmGatewayConfig): void {
  const baseUrlProblem = findBaseUrlProblem(config.baseUrl);
  if (baseUrlProblem !== undefined) {
    throw new IbmGatewayConfigError("baseUrl", baseUrlProblem);
  }
  if (!isValidApiKey(config.apiKey)) {
    throw new IbmGatewayConfigError("apiKey", API_KEY_PROBLEM);
  }
}
