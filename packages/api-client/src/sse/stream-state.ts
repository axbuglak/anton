import { BACKOFF_BASE_MS } from "./backoff.js";

/** What survives from one connection attempt to the next. Mutated by the attempt that owns it. */
export interface StreamState {
  /** Highest `seq` handed to the consumer. The next event must be exactly one above. */
  lastSeq: number;
  /** Failures in a row. Reset whenever an event is delivered. */
  failures: number;
  /** Base of the backoff: the default, or the server's `retry:` hint. */
  retryBaseMs: number;
  /** A seq jump already caused one reconnect. A second jump before progress is a violation. */
  gapReconnected: boolean;
}

export function createStreamState(afterSeq: number): StreamState {
  return { lastSeq: afterSeq, failures: 0, retryBaseMs: BACKOFF_BASE_MS, gapReconnected: false };
}
