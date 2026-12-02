import type { AntonEvent } from "@anton/shared";
import { rejectWithReason } from "../abortable.js";
import type { SseDeps } from "./types.js";

// Hand-written on purpose: api-client must not import server code. The shapes follow ADR-0014.
export const RUN_ID = "run_01ABC";
const CONVERSATION_ID = "conv_01ABC";
const MESSAGE_ID = "msg_01ABC";

export function deltaEvent(seq: number, text = `t${String(seq)}`): AntonEvent {
  return {
    type: "assistant.delta",
    version: 1,
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    seq,
    timestamp: "2026-01-02T03:04:05.678Z",
    payload: { messageId: MESSAGE_ID, text },
  };
}

export function startedEvent(seq = 1): AntonEvent {
  return {
    type: "run.started",
    version: 1,
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    seq,
    timestamp: "2026-01-02T03:04:05.678Z",
    payload: { userMessageId: MESSAGE_ID },
  };
}

export function completedEvent(seq: number): AntonEvent {
  return {
    type: "run.completed",
    version: 1,
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    seq,
    timestamp: "2026-01-02T03:04:05.678Z",
    payload: {
      messageId: MESSAGE_ID,
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2 },
    },
  };
}

/** The server's frame layout: id, event, single-line data, blank line. */
export function frame(event: AntonEvent): string {
  return `id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function errorBody(code: string): string {
  return JSON.stringify({ error: { code, message: "server text", requestId: "req_1" } });
}

export interface FakeClock {
  readonly deps: Pick<SseDeps, "setTimer" | "clearTimer">;
  /** Timers set and not yet fired or cleared. */
  readonly pending: () => number;
  /** Delays of every timer ever set, in order. */
  readonly delays: readonly number[];
  /** Fires the earliest pending timer with exactly this delay. Fails the test when there is none. */
  readonly fire: (delayMs: number) => void;
  /** Waits until a timer with exactly this delay is pending (see `waitUntil`), then fires it. */
  readonly fireWhenSet: (delayMs: number) => Promise<void>;
}

const MAX_WAIT_TURNS = 1_000;

/**
 * Waits for a condition by yielding macrotask turns, so every promise callback and stream read
 * in between runs. Bounded: a condition that never comes fails the test loudly instead of
 * hanging it. The turns are not injected timers, so the fake clock is unaffected.
 */
export async function waitUntil(condition: () => boolean, description: string): Promise<void> {
  for (let turn = 0; turn < MAX_WAIT_TURNS; turn += 1) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => {
      globalThis.setTimeout(resolve, 0);
    });
  }
  throw new Error(`gave up waiting for ${description}`);
}

export function createFakeClock(): FakeClock {
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  const delays: number[] = [];
  let nextHandle = 1;
  const hasTimer = (delayMs: number): boolean =>
    [...timers.values()].some((timer) => timer.delayMs === delayMs);
  const fire = (delayMs: number): void => {
    const match = [...timers.entries()].find(([, timer]) => timer.delayMs === delayMs);
    if (match === undefined) {
      throw new Error(`no pending timer with delay ${String(delayMs)}`);
    }
    timers.delete(match[0]);
    match[1].callback();
  };
  return {
    deps: {
      setTimer: (callback, delayMs) => {
        const handle = nextHandle;
        nextHandle += 1;
        timers.set(handle, { callback, delayMs });
        delays.push(delayMs);
        return handle;
      },
      clearTimer: (handle) => {
        timers.delete(handle as number);
      },
    },
    pending: () => timers.size,
    delays,
    fire,
    fireWhenSet: async (delayMs) => {
      await waitUntil(() => hasTimer(delayMs), `a timer of ${String(delayMs)} ms`);
      fire(delayMs);
    },
  };
}

const encoder = new TextEncoder();

export interface ScriptedBody {
  readonly stream: ReadableStream<Uint8Array>;
  /** Pushes a chunk (string or bytes) to the reader. */
  readonly push: (chunk: string | Uint8Array) => void;
  readonly close: () => void;
  readonly cancelled: () => boolean;
}

/** A body the test feeds by hand, so "nothing arrives" and "arrives later" are expressible. */
export function createScriptedBody(): ScriptedBody {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return {
    stream,
    push: (chunk) => {
      controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
    },
    close: () => {
      controller.close();
    },
    cancelled: () => wasCancelled,
  };
}

export type Reply =
  | { readonly kind: "stream"; readonly body: ScriptedBody; readonly contentType?: string }
  | { readonly kind: "error"; readonly status: number; readonly body: string }
  | { readonly kind: "throw"; readonly error: unknown }
  | { readonly kind: "hang" };

export interface RecordedRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

export interface ScriptedFetch {
  readonly fetch: SseDeps["fetch"];
  readonly requests: readonly RecordedRequest[];
}

/** Answers the nth request with the nth reply. A request past the script fails the test. */
export function createScriptedFetch(replies: readonly Reply[]): ScriptedFetch {
  const requests: RecordedRequest[] = [];
  const fetch: SseDeps["fetch"] = (input, init) => {
    const reply = replies[requests.length];
    const signal = init?.signal;
    if (reply === undefined || signal === undefined || signal === null) {
      return Promise.reject(new Error("unscripted request"));
    }
    requests.push({
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init?.headers),
      signal,
    });
    return respond(reply, signal);
  };
  return { fetch, requests };
}

function respond(reply: Reply, signal: AbortSignal): Promise<Response> {
  if (reply.kind === "throw") {
    return Promise.reject(
      reply.error instanceof Error ? reply.error : new Error("scripted failure"),
    );
  }
  if (reply.kind === "hang") {
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        rejectWithReason(reject, signal);
      });
    });
  }
  if (reply.kind === "error") {
    return Promise.resolve(
      new Response(reply.body, {
        status: reply.status,
        headers: { "content-type": "application/json" },
      }),
    );
  }
  return Promise.resolve(
    new Response(reply.body.stream, {
      status: 200,
      headers: { "content-type": reply.contentType ?? "text/event-stream; charset=utf-8" },
    }),
  );
}

export function streamReply(body: ScriptedBody, contentType?: string): Reply {
  return contentType === undefined
    ? { kind: "stream", body }
    : { kind: "stream", body, contentType };
}

export function createDeps(
  scripted: ScriptedFetch,
  clock: FakeClock,
  random: () => number = () => 0.5,
): SseDeps {
  return { baseUrl: "http://anton.test", fetch: scripted.fetch, random, ...clock.deps };
}
