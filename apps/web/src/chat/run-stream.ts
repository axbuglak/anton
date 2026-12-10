import {
  ApiError,
  ReplayGapError,
  StreamAbandonedError,
  StreamProtocolError,
} from "@anton/api-client";
import type { ApiClient } from "@anton/api-client";
import { isTerminalEvent } from "@anton/shared";
import type { ChatAction } from "./chat-types.js";
import type { FrameBatcher } from "./frame-batcher.js";

export type StreamOutcome = "terminal" | "ended";

export interface ConsumeRunEventsParams {
  readonly api: ApiClient;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly batcher: FrameBatcher;
  readonly dispatch: (action: ChatAction) => void;
  /** Called for every event received, before it is applied. */
  readonly onEvent: () => void;
}

/**
 * Feeds the events of one run into the reducer. Always reads from the start: the client resumes
 * by itself after a dropped connection, and a reattach replays everything into a cleared message.
 * Text deltas of the known assistant message go through the batcher (one render per frame); the
 * first delta and every other event are applied at once, after pending text, so order is kept.
 * Returns "ended" when the stream closes without a terminal event.
 */
export async function consumeRunEvents(params: ConsumeRunEventsParams): Promise<StreamOutcome> {
  const { api, runId, signal, batcher, dispatch, onEvent } = params;
  const connection = { isReconnecting: false };
  let batchedMessageId: string | null = null;

  const events = api.streamRunEvents(runId, {
    signal,
    onReconnect: () => {
      connection.isReconnecting = true;
      dispatch({ type: "reconnecting", value: true });
    },
  });

  for await (const event of events) {
    onEvent();
    if (connection.isReconnecting) {
      connection.isReconnecting = false;
      dispatch({ type: "reconnecting", value: false });
    }
    if (event.type === "assistant.delta" && event.payload.messageId === batchedMessageId) {
      batcher.push(event.payload.text);
      continue;
    }
    batcher.flushNow();
    dispatch({ type: "streamEvent", event });
    if (event.type === "assistant.delta") batchedMessageId = event.payload.messageId;
    if (isTerminalEvent(event)) return "terminal";
  }
  batcher.flushNow();
  return "ended";
}

/** A 404 on the stream: the server lost the event buffer (a restart) but may still hold the run. */
export function isRunNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.code === "run_not_found";
}

export interface FollowRunParams extends ConsumeRunEventsParams {
  /**
   * The stream cannot continue, but the server may still hold the run: reload and reattach.
   * `bufferGone` is true for a 404 on the stream: the run may be paused and waiting.
   */
  readonly onRecoverable: (reason?: { readonly bufferGone: boolean }) => void;
  /** Nothing to recover from: show the error. */
  readonly onFatal: (error: unknown) => void;
}

// These all mean "the events we wanted are not reachable from here", not "the run failed".
function isRecoverableStreamError(error: unknown): boolean {
  if (error instanceof ReplayGapError) return true;
  if (error instanceof ApiError) return error.code === "run_not_found";
  return error instanceof StreamAbandonedError || error instanceof StreamProtocolError;
}

/** Follows a run until a terminal event, routing every other way out to the two callbacks. */
export async function followRun(params: FollowRunParams): Promise<void> {
  try {
    const outcome = await consumeRunEvents(params);
    if (outcome === "ended" && !params.signal.aborted) params.onRecoverable();
  } catch (error) {
    if (params.signal.aborted) return;
    if (isRecoverableStreamError(error)) {
      params.onRecoverable(isRunNotFound(error) ? { bufferGone: true } : undefined);
    } else params.onFatal(error);
  }
}
