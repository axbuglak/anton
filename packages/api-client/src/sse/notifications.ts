import { notificationStreamEventSchema } from "@anton/shared";
import type { NotificationStreamEvent } from "@anton/shared";
import { StreamProtocolError } from "../errors.js";
import { abortable } from "../abortable.js";
import { notificationStreamPath } from "../paths.js";
import type { NotificationStreamOptions } from "../types.js";
import { clampServerRetryMs } from "./backoff.js";
import { RetryableStreamFailure } from "./failures.js";
import { createIdleTimer } from "./idle-timer.js";
import { asTransportFailure, openStream } from "./open-stream.js";
import { createSseParser } from "./parser.js";
import { backOffBeforeReconnect } from "./reconnect.js";
import { createStreamState } from "./stream-state.js";
import type { StreamState } from "./stream-state.js";
import type { SseDeps } from "./types.js";

const NOTIFICATION_EVENT = "notification";

function parseNotificationData(data: string): NotificationStreamEvent {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    throw new StreamProtocolError();
  }
  const parsed = notificationStreamEventSchema.safeParse(json);
  // The data is never echoed: it is server text, but a fixed error is all a caller needs.
  if (!parsed.success) throw new StreamProtocolError();
  return parsed.data;
}

/** One connection. Yields events until the connection drops, then throws a retryable failure. */
async function* runAttempt(
  deps: SseDeps,
  state: StreamState,
  caller: AbortSignal | undefined,
): AsyncGenerator<NotificationStreamEvent, never, void> {
  const connection = new AbortController();
  const abortWithCaller = (): void => {
    connection.abort(caller?.reason);
  };
  caller?.addEventListener("abort", abortWithCaller, { once: true });
  const idle = createIdleTimer(deps, () => {
    connection.abort(new RetryableStreamFailure());
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    idle.arm();
    // No Last-Event-ID: the stream is live only. A client lists again to catch up.
    const body = await openStream(deps, notificationStreamPath(), 0, connection.signal);
    const activeReader = body.getReader();
    reader = activeReader;
    const decoder = new TextDecoder();
    const parser = createSseParser();
    let chunks = 0;
    for (;;) {
      idle.arm();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await abortable(() => activeReader.read(), connection.signal);
      } catch (error) {
        throw asTransportFailure(error, connection.signal);
      }
      idle.clear();
      if (chunk.done) throw new RetryableStreamFailure();
      chunks += 1;
      // A second chunk (the first heartbeat or an event) proves the connection is alive, so the
      // next drop starts the backoff again from the base.
      if (chunks > 1) state.failures = 0;
      for (const frame of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        if (frame.retry !== null) state.retryBaseMs = clampServerRetryMs(frame.retry);
        if (frame.data === null || frame.event !== NOTIFICATION_EVENT) continue;
        state.failures = 0;
        yield parseNotificationData(frame.data);
      }
    }
  } finally {
    idle.clear();
    caller?.removeEventListener("abort", abortWithCaller);
    connection.abort();
    await reader?.cancel().catch(() => undefined);
  }
}

/**
 * Live notifications. Reconnects with jittered backoff and never ends by itself: it stops when
 * `signal` aborts (rejecting with the signal's reason), on a non-retryable answer (401, 404, ...),
 * or with `StreamAbandonedError` once reconnecting keeps failing.
 */
export async function* streamNotifications(
  deps: SseDeps,
  options: NotificationStreamOptions = {},
): AsyncGenerator<NotificationStreamEvent, void, void> {
  const state = createStreamState(0);
  const { signal } = options;
  for (;;) {
    signal?.throwIfAborted();
    try {
      yield* runAttempt(deps, state, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof RetryableStreamFailure)) throw error;
      await backOffBeforeReconnect(
        deps,
        state,
        {
          ...(signal === undefined ? {} : { signal }),
          onReconnect: (info) => {
            options.onReconnect?.({ attempt: info.attempt, delayMs: info.delayMs });
          },
        },
        error.cause,
      );
    }
  }
}
