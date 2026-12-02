import {
  CancelledError,
  MalformedResponseError,
  ProviderError,
  TimeoutError,
  UnavailableError,
} from "../../contracts/index.js";
import type { ModelStreamEvent } from "../../contracts/index.js";
import { mapHttpFailure } from "./error-mapper.js";
import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type { HttpStreamResponse } from "./http-client.js";
import type { AttemptGuard } from "./idle-watchdog.js";
import { SseLineTooLongError, createSseParser } from "./sse-parser.js";
import { createStreamMapper } from "./stream-mapper.js";
import type { ToolNameTable } from "./tool-name-mapper.js";

const EVENT_STREAM_MEDIA_TYPE = "text/event-stream";
const CONTENT_TYPE_HEADER = "content-type";

/**
 * Checks the answer to a stream request: any non-2xx status is mapped like in `generate` (its body
 * is empty by construction), and a 2xx answer must really be an event stream.
 */
export function assertEventStreamResponse(response: HttpStreamResponse): void {
  if (response.status < 200 || response.status >= 300) {
    throw mapHttpFailure(response.status, response.headers);
  }
  const contentType = response.headers.get(CONTENT_TYPE_HEADER);
  if (contentType?.toLowerCase().startsWith(EVENT_STREAM_MEDIA_TYPE) !== true) {
    throw new MalformedResponseError("Gateway stream has an unexpected content type");
  }
}

/**
 * Reads an open event stream and yields its canonical events, ending with `done`. Throws on any
 * failure, including a cancellation: the caller turns the throw into the terminal `error` event.
 *
 * Pull-based: the next chunk is read only when the consumer asks for the next event. The idle timer
 * is paused while the consumer holds an event, so only the gateway's own silence can time out.
 *
 * The body is closed and the guard disposed BEFORE `done` is yielded. Otherwise the generator would
 * sit at that yield with the connection open and the timer running, and a timeout or an abort in
 * that gap would surface as a second terminal event after `done`. A failure to close the body at
 * that point is non-fatal (the answer is complete), so it is reported through `onCleanupFailure`
 * and `done` is still delivered.
 */
export async function* readStreamEvents(
  body: AsyncIterable<Uint8Array>,
  guard: AttemptGuard,
  callerSignal: AbortSignal | undefined,
  table: ToolNameTable,
  onCleanupFailure: () => void,
): AsyncGenerator<ModelStreamEvent> {
  const parser = createSseParser();
  const mapper = createStreamMapper(table);
  let doneEvent: ModelStreamEvent | undefined;

  try {
    // Leaving this loop early (after [DONE], a throw, or a consumer `return()`) closes the body.
    for await (const chunk of body) {
      // Any byte, a comment line included, proves the gateway is alive.
      guard.reset();
      throwIfCancelled(callerSignal);
      for (const message of parser.push(chunk)) {
        for (const event of mapper.accept(message.data)) {
          throwIfCancelled(callerSignal);
          if (event.type === "done") {
            doneEvent = event;
            continue;
          }
          guard.pause();
          yield event;
          guard.reset();
        }
      }
      // Messages after [DONE] in the same chunk are ignored by the mapper.
      if (mapper.done) {
        break;
      }
    }
  } catch (error) {
    // After [DONE] the only thing left to fail is closing the body (the `break` above).
    if (doneEvent === undefined) {
      throw error;
    }
    onCleanupFailure();
  }

  guard.dispose();
  if (doneEvent === undefined) {
    parser.end();
    mapper.finish(); // Throws: the body ended before [DONE].
    return;
  }
  throwIfCancelled(callerSignal);
  yield doneEvent;
}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CancelledError("Request was cancelled");
  }
}

/**
 * Normalizes whatever a stream attempt threw. The guard's flags say why it aborted, which is more
 * reliable than matching error names. The caller's abort wins over a timeout.
 *
 * Every message is fixed and no upstream content is kept as a cause: a chunk or an unknown error
 * could quote a response body or the key.
 */
export function toStreamError(
  error: unknown,
  guard: AttemptGuard | undefined,
  callerSignal: AbortSignal | undefined,
): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (guard?.callerAborted === true || callerSignal?.aborted === true) {
    return new CancelledError("Request was cancelled");
  }
  if (guard?.timedOut === true) {
    return new TimeoutError("Gateway stream exceeded its idle or total time limit");
  }
  if (error instanceof SseLineTooLongError) {
    return new MalformedResponseError("Gateway stream line exceeds the size limit");
  }
  if (error instanceof ResponseTooLargeError) {
    return new MalformedResponseError("Gateway response exceeds the size limit");
  }
  if (error instanceof HttpTransportError) {
    // Mid-stream this can follow text the caller already received, so it must not blindly retry.
    return new UnavailableError("Could not reach the gateway", { cause: error });
  }
  return new MalformedResponseError("Unexpected failure while reading the gateway stream");
}
