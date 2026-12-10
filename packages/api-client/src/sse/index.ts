import type { AntonEvent } from "@anton/shared";
import { StreamProtocolError } from "../errors.js";
import { InvalidArgumentError } from "../http/invalid-argument-error.js";
import { runEventsPath } from "../paths.js";
import type { StreamOptions } from "../types.js";
import { runAttempt } from "./attempt.js";
import { RetryableStreamFailure } from "./failures.js";
import { backOffBeforeReconnect } from "./reconnect.js";
import { createStreamState } from "./stream-state.js";
import type { SseDeps } from "./types.js";

export type { SseDeps } from "./types.js";
export { computeBackoffMs } from "./backoff.js";
export { createSseParser } from "./parser.js";
export type { SseFrame, SseParser } from "./parser.js";

// The server reads at most 15 digits of Last-Event-ID (MAX_LAST_EVENT_ID_DIGITS) and answers a
// longer value with 400, which a retry cannot fix.
const MAX_AFTER_SEQ = 999_999_999_999_999;

function resolveAfterSeq(afterSeq: number | undefined): number {
  const resolved = afterSeq ?? 0;
  if (!Number.isSafeInteger(resolved) || resolved < 0 || resolved > MAX_AFTER_SEQ) {
    throw new InvalidArgumentError("afterSeq");
  }
  return resolved;
}

/**
 * Streams the events of one run until its terminal event. Reconnects with `Last-Event-ID` when
 * the connection drops, goes idle or the server is full, and never yields an event twice or out
 * of order. Rejects with the typed errors of errors.ts, or with the abort reason of
 * `options.signal`. Stopping the iteration early closes the connection.
 *
 * Resume from the last `seq` the caller received. That is never the terminal event, because a
 * terminal event ends the stream. An `afterSeq` at or past the terminal `seq` of a finished run
 * gets an empty 200 that closes at once, which looks like a drop: the stream reconnects until its
 * failure budget is spent and then rejects with `StreamAbandonedError`.
 */
export async function* streamRunEvents(
  deps: SseDeps,
  runId: string,
  options: StreamOptions = {},
): AsyncGenerator<AntonEvent, void, void> {
  const path = runEventsPath(runId);
  const state = createStreamState(resolveAfterSeq(options.afterSeq));
  const { signal } = options;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const outcome = yield* runAttempt(deps, path, runId, state, signal);
      if (outcome === "completed") {
        return;
      }
      // One immediate reconnect lets the server answer with the missing events or a 410. A second
      // jump without progress in between means the server cannot be trusted to be complete.
      if (state.gapReconnected) {
        throw new StreamProtocolError();
      }
      state.gapReconnected = true;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof RetryableStreamFailure)) {
        throw error;
      }
      await backOffBeforeReconnect(deps, state, options, error.cause);
    }
  }
}
export { streamNotifications } from "./notifications.js";
