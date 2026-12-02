/**
 * Internal marker: this attempt failed in a way worth another try (connection, read, idle
 * timeout, capacity). It never leaves the SSE module: the caller sees the original error only
 * inside `StreamAbandonedError.cause`.
 */
export class RetryableStreamFailure extends Error {
  constructor(options?: ErrorOptions) {
    super("The event stream attempt failed", options);
    this.name = "RetryableStreamFailure";
  }
}
