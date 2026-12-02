import type { AntonEvent } from "@anton/shared";
import { isTerminalEvent } from "@anton/shared";
import { StreamProtocolError } from "../errors.js";
import { clampServerRetryMs } from "./backoff.js";
import { abortable } from "../abortable.js";
import { RetryableStreamFailure } from "./failures.js";
import { contentOfFrame } from "./frame-event.js";
import type { FrameContent } from "./frame-event.js";
import { createIdleTimer } from "./idle-timer.js";
import { asTransportFailure, openStream } from "./open-stream.js";
import { createSseParser } from "./parser.js";
import type { StreamState } from "./stream-state.js";
import type { SseDeps } from "./types.js";

/** `completed`: the terminal event was delivered. `gap`: the server skipped a `seq`. */
export type AttemptOutcome = "completed" | "gap";

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  connection: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await abortable(() => reader.read(), connection);
  } catch (error) {
    throw asTransportFailure(error, connection);
  }
}

function seqOf(content: FrameContent): number | null {
  switch (content.kind) {
    case "event":
      return content.event.seq;
    case "skipped":
      return content.seq;
    case "none":
      return null;
  }
}

/**
 * One connection. Yields the new events in order, resolves with how it ended, and throws
 * `RetryableStreamFailure` for anything a reconnect can fix. Its `finally` leaves nothing
 * behind: no timer, no abort listener, no open reader, also when the consumer stops early.
 */
export async function* runAttempt(
  deps: SseDeps,
  path: string,
  runId: string,
  state: StreamState,
  caller: AbortSignal | undefined,
): AsyncGenerator<AntonEvent, AttemptOutcome, void> {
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
    // Armed before the fetch too: a server that accepts the socket and says nothing is idle.
    idle.arm();
    const body = await openStream(deps, path, state.lastSeq, connection.signal);
    reader = body.getReader();
    // Streaming mode keeps a multi-byte character that is split across chunks intact.
    const decoder = new TextDecoder();
    const parser = createSseParser();
    for (;;) {
      // Idle only counts waiting for the server, not time the consumer spends on an event.
      idle.arm();
      const chunk = await readChunk(reader, connection.signal);
      idle.clear();
      const text = chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      for (const frame of parser.push(text)) {
        if (frame.retry !== null) {
          state.retryBaseMs = clampServerRetryMs(frame.retry);
        }
        const content = contentOfFrame(frame);
        if (content.kind === "event" && content.event.runId !== runId) {
          throw new StreamProtocolError();
        }
        const seq = seqOf(content);
        // After a reconnect the server replays from `Last-Event-ID`, but a duplicate is harmless.
        if (seq === null || seq <= state.lastSeq) {
          continue;
        }
        if (seq !== state.lastSeq + 1) {
          return "gap";
        }
        state.lastSeq = seq;
        state.failures = 0;
        state.gapReconnected = false;
        if (content.kind === "event") {
          yield content.event;
          if (isTerminalEvent(content.event)) {
            return "completed";
          }
        }
      }
      if (chunk.done) {
        // Closing without a terminal event is a drop, not an ending.
        throw new RetryableStreamFailure();
      }
    }
  } finally {
    idle.clear();
    caller?.removeEventListener("abort", abortWithCaller);
    connection.abort();
    // The stream may already be errored or released. A failed cancel changes nothing.
    await reader?.cancel().catch(() => undefined);
  }
}
