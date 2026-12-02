import type { OutgoingHttpHeaders } from "node:http";
import type { AntonEvent, EventBus, EventListener, Subscription } from "@anton/domain";
import { isTerminalEvent } from "@anton/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import { REQUEST_ID_HEADER } from "../app/request-id.js";
import type { Logger } from "../logging/logger.js";
import { formatSseComment, formatSseEvent, formatSseRetry } from "./format-sse.js";
import type { IntervalScheduler } from "./interval-scheduler.js";
import { parseLastEventId } from "./parse-last-event-id.js";
import type { SseConnectionHandle, SseConnectionRegistry } from "./sse-connection-registry.js";
import {
  HEARTBEAT_INTERVAL_MS,
  MAX_BLOCKED_HEARTBEAT_TICKS,
  MAX_PENDING_WRITE_BYTES,
  SSE_RETRY_MS,
} from "./sse-constants.js";
import { createSseWriter } from "./sse-writer.js";

const HTTP_OK = 200;
const HEARTBEAT_COMMENT = "ping";
const NOOP = (): void => undefined;

export interface StreamRunEventsDependencies {
  readonly bus: EventBus;
  readonly registry: SseConnectionRegistry;
  readonly scheduleInterval: IntervalScheduler;
  readonly heartbeatIntervalMs?: number;
  readonly retryMs?: number;
  readonly maxPendingWriteBytes?: number;
  /** Defaults to the request logger. Only the run ID and the last event ID are ever logged. */
  readonly logger?: Pick<Logger, "info" | "warn">;
}

export interface StreamRunEventsOptions {
  readonly runId: string;
}

interface SubscribedRun {
  readonly replay: readonly AntonEvent[];
  readonly runEnded: boolean;
  readonly subscription: Subscription;
}

interface RunStream {
  readonly listener: EventListener;
  /** Resolves when the response has closed. */
  start(run: SubscribedRun): Promise<void>;
  /** For shutdown: ends the stream, or drops it when the client is not reading. */
  close(): void;
}

/**
 * Streams one run to the client as SSE: replay of missed events, then live events, until the
 * terminal event or a disconnect. Failures before the stream starts get a normal error
 * response. Resolves when the stream has ended, so a route can `await` it and return `reply`.
 *
 * Routes must authorize and finish their own async work before calling this: the connection
 * slot is taken here and the socket is hijacked right after.
 */
export async function streamRunEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  dependencies: StreamRunEventsDependencies,
  options: StreamRunEventsOptions,
): Promise<void> {
  // A client that left while the route was busy has nothing to stream to, and its `close`
  // event is already gone, so no listener attached now would ever release a slot.
  if (reply.raw.destroyed || reply.raw.writableEnded) {
    return;
  }
  const lastEventId = parseLastEventId(request.headers["last-event-id"]);
  if (!lastEventId.ok) {
    sendErrorResponse(reply, request, 400, "bad_request", "Invalid Last-Event-ID header");
    return;
  }

  // The slot's close callback exists before the stream does. Nothing can fire it in between.
  let closeStream = NOOP;
  const slot = dependencies.registry.tryAcquire(() => {
    closeStream();
  });
  if (slot === null) {
    sendErrorResponse(reply, request, 503, "sse_capacity", "Too many open event streams");
    return;
  }

  // Created right away: its `close` listener is what releases the slot from here on.
  const stream = createRunStream(request, reply, slot, dependencies, {
    runId: options.runId,
    afterSeq: lastEventId.afterSeq,
  });
  closeStream = () => {
    stream.close();
  };
  try {
    const result = dependencies.bus.subscribe(options.runId, stream.listener, {
      afterSeq: lastEventId.afterSeq,
    });
    if (result.status === "unknown-run") {
      slot.release();
      sendErrorResponse(reply, request, 404, "run_not_found", "Run not found");
      return;
    }
    if (result.status === "gap") {
      slot.release();
      sendErrorResponse(reply, request, 410, "replay_gap", "Events are no longer buffered");
      return;
    }
    await stream.start(result);
  } catch (error) {
    slot.release();
    // The error handler turns it into a fixed 500 and logs the details.
    throw error;
  }
}

function definedHeaders(
  headers: Record<string, string | number | string[] | undefined>,
): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
}

function createRunStream(
  request: FastifyRequest,
  reply: FastifyReply,
  slot: SseConnectionHandle,
  dependencies: StreamRunEventsDependencies,
  settings: { readonly runId: string; readonly afterSeq: number },
): RunStream {
  const { runId } = settings;
  const raw = reply.raw;
  const logger = dependencies.logger ?? request.log;
  const writer = createSseWriter(raw, dependencies.maxPendingWriteBytes ?? MAX_PENDING_WRITE_BYTES);
  const closed = new Promise<void>((resolve) => raw.once("close", resolve));
  let subscription: Subscription | undefined;
  let cancelHeartbeat = NOOP;
  // The last seq written to the client. The next event must be exactly one above it.
  let lastEventId = settings.afterSeq;
  let blockedTicks = 0;
  let started = false;
  let finished = false;
  let released = false;

  // The slot is only given back here, when the socket is really gone: a client that stops
  // reading keeps its slot until it is dropped, so the cap counts open sockets.
  function release(): void {
    if (released) {
      return;
    }
    released = true;
    subscription?.unsubscribe();
    cancelHeartbeat();
    slot.release();
    if (started) {
      logger.info({ runId, lastEventId }, "event stream closed");
    }
  }

  raw.on("close", release);
  raw.on("error", release);

  // Stops live delivery at once. The heartbeat stays until `close`, so a client that never
  // reads the tail of a finished stream is still dropped.
  function finish(): void {
    if (finished) {
      return;
    }
    finished = true;
    subscription?.unsubscribe();
    writer.end();
  }

  function abort(message: string): void {
    logger.warn({ runId, lastEventId }, message);
    raw.destroy();
    release();
  }

  function frameFor(event: AntonEvent): string | null {
    if (event.seq === lastEventId + 1) {
      return formatSseEvent(event);
    }
    // The client would miss events: dropping it makes it reconnect and get a replay_gap.
    abort("event stream seq jump");
    return null;
  }

  function writeLiveEvent(event: AntonEvent): void {
    const frame = frameFor(event);
    if (frame === null) {
      return;
    }
    writer.write(frame);
    lastEventId = event.seq;
    if (isTerminalEvent(event)) {
      finish();
    }
  }

  // Checked as a whole first, so a replay with a jump writes none of its events.
  function writeReplay(replay: readonly AntonEvent[]): boolean {
    const frames: string[] = [];
    let expectedSeq = lastEventId;
    for (const event of replay) {
      if (event.seq !== expectedSeq + 1) {
        abort("event stream seq jump");
        return false;
      }
      frames.push(formatSseEvent(event));
      expectedSeq = event.seq;
    }
    writer.writeReplay(frames);
    lastEventId = expectedSeq;
    return true;
  }

  function sendHeartbeat(): void {
    if (released) {
      return;
    }
    if (writer.isBlocked) {
      blockedTicks += 1;
      if (blockedTicks >= MAX_BLOCKED_HEARTBEAT_TICKS) {
        abort("event stream client is not reading");
      }
      return;
    }
    blockedTicks = 0;
    writer.write(formatSseComment(HEARTBEAT_COMMENT));
  }

  function writeHead(): void {
    reply.hijack();
    // Hijacking skips Fastify's send path, including the onSend hook that adds the request ID.
    raw.writeHead(HTTP_OK, {
      ...definedHeaders(reply.getHeaders()),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      [REQUEST_ID_HEADER]: request.id,
    });
    // Small frames must leave at once, and an idle stream must not hit a socket timeout.
    raw.socket?.setNoDelay(true);
    raw.socket?.setTimeout(0);
    raw.flushHeaders();
  }

  // The bus calls these on the publisher's stack: a throw here would reach the publisher.
  const listener: EventListener = {
    onEvent(event) {
      if (released || finished) {
        return;
      }
      try {
        writeLiveEvent(event);
      } catch {
        abort("event stream write failed");
      }
    },
    onClose() {
      finish();
    },
  };

  function start(run: SubscribedRun): Promise<void> {
    subscription = run.subscription;
    started = true;
    try {
      writeHead();
      writer.write(formatSseRetry(dependencies.retryMs ?? SSE_RETRY_MS));
      if (writeReplay(run.replay) && run.runEnded) {
        finish();
      }
    } catch {
      abort("event stream start failed");
      return closed;
    }
    if (!released) {
      cancelHeartbeat = dependencies.scheduleInterval(
        sendHeartbeat,
        dependencies.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
      );
    }
    return closed;
  }

  function close(): void {
    if (writer.isBlocked) {
      raw.destroy();
      release();
    } else {
      finish();
    }
  }

  return { listener, start, close };
}
