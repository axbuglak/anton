import { createServer } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";

const LOOPBACK_ADDRESS = "127.0.0.1";
const EPHEMERAL_PORT = 0;
const COMPLETIONS_PATH = "/v1/chat/completions";

const STATUS_UNAUTHORIZED = 401;
const STATUS_NOT_FOUND = 404;
const STATUS_NOT_IMPLEMENTED = 501;

/** More than the partial body that is actually sent, so the client sees the body cut short. */
const ANNOUNCED_BODY_BYTES = 10_000;
const PARTIAL_BODY = '{"id":"chatcmpl-cut';

/** The content type the real gateway streams with (fixture `openai-stream`). */
const EVENT_STREAM_CONTENT_TYPE = "text/event-stream; charset=utf-8";

/** What the mock gateway does for one request. */
export type MockReply =
  | {
      readonly kind: "respond";
      readonly status: number;
      readonly headers?: Readonly<Record<string, string>>;
      /** Sent as JSON. Ignored when `text` is set. */
      readonly json?: unknown;
      /** Sent as is, for a body that is not valid JSON. */
      readonly text?: string;
    }
  /** Accepts the request and never answers, until the client gives up or the server is disposed. */
  | { readonly kind: "stall" }
  /** Starts a 200 answer and destroys the socket before the announced body is complete. */
  | { readonly kind: "reset-mid-body" }
  /** A 200 server-sent-events answer that plays `steps` in order. */
  | { readonly kind: "stream"; readonly steps: readonly StreamStep[] }
  /**
   * Picks a reply per request: `stream` when the body asks for `"stream": true`, else `complete`.
   * One scenario can then serve both the generate and the stream half of a conformance case.
   */
  | { readonly kind: "by-mode"; readonly complete: MockReply; readonly stream: MockReply };

/** One action of a streamed answer. Each `write` is flushed on its own, so tests can split a chunk anywhere. */
export type StreamStep =
  | { readonly write: string | Uint8Array }
  | { readonly wait: number }
  /** Writes nothing more and never ends the answer, until the client gives up or the server is disposed. */
  | { readonly stall: true }
  /** Destroys the socket mid-stream. */
  | { readonly disconnect: true };

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The parsed JSON body, or the raw text when it was not valid JSON. */
  readonly body: unknown;
}

export interface MockGatewayOptions {
  /** Requests without `Authorization: Bearer <expectedApiKey>` get a 401 and use up no reply. */
  readonly expectedApiKey: string;
  /** Served in order, one per authenticated request. */
  readonly replies: readonly MockReply[];
}

export interface MockGateway {
  /** For example `http://127.0.0.1:41234`, with no trailing slash. */
  readonly baseUrl: string;
  /** Every request received so far, in order, including unauthenticated ones. */
  readonly requests: readonly RecordedRequest[];
  /** How many answers were cut short because the client closed its connection. */
  closedRequestCount(): number;
  /** Resolves once at least `count` answers were cut short by the client closing its connection. */
  waitForClosedRequests(count: number): Promise<void>;
  /** Stops the server and drops open connections, so a stalled request cannot keep it alive. */
  dispose(): Promise<void>;
}

/**
 * A local stand-in for the IBM gateway: `POST /v1/chat/completions` on an ephemeral loopback port
 * that serves scripted replies in order. Test-only, excluded from the build.
 */
export async function startMockGateway(options: MockGatewayOptions): Promise<MockGateway> {
  const requests: RecordedRequest[] = [];
  const remainingReplies = [...options.replies];
  const cutShort = createCutShortTracker();

  const server = createServer((request, response) => {
    cutShort.watch(response);
    handleRequest(request, response, options.expectedApiKey, remainingReplies, requests).catch(
      // The client went away mid-request. That is part of the timeout and cancellation scenarios.
      () => {
        response.destroy();
      },
    );
  });
  await listen(server);

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Mock gateway did not bind to a TCP port");
  }

  return {
    baseUrl: `http://${LOOPBACK_ADDRESS}:${String(address.port)}`,
    requests,
    closedRequestCount: () => cutShort.count(),
    waitForClosedRequests: (count) => cutShort.waitFor(count),
    dispose: () => stop(server),
  };
}

/**
 * Counts answers that ended before they were complete. A client abort is the usual cause, which
 * is how a test proves the socket was really closed. The mock's own `disconnect` and
 * `reset-mid-body` replies count too.
 */
function createCutShortTracker() {
  let cutShortCount = 0;
  let waiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];

  return {
    watch(response: ServerResponse): void {
      response.once("close", () => {
        if (response.writableFinished) {
          return;
        }
        cutShortCount += 1;
        for (const waiter of waiters.filter((entry) => cutShortCount >= entry.count)) {
          waiter.resolve();
        }
        waiters = waiters.filter((waiter) => cutShortCount < waiter.count);
      });
    },
    count: () => cutShortCount,
    waitFor(count: number): Promise<void> {
      if (cutShortCount >= count) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        waiters.push({ count, resolve });
      });
    },
  };
}

type MockHttpServer = ReturnType<typeof createServer>;

function listen(server: MockHttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(EPHEMERAL_PORT, LOOPBACK_ADDRESS, resolve);
  });
}

async function stop(server: MockHttpServer): Promise<void> {
  // Before close(): a stalled request holds its connection open, and close() alone waits for it.
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  expectedApiKey: string,
  remainingReplies: MockReply[],
  requests: RecordedRequest[],
): Promise<void> {
  const body = parseBody(await readText(request));
  const method = request.method ?? "";
  const path = request.url ?? "";
  requests.push({ method, path, headers: request.headers, body });

  if (method !== "POST" || path !== COMPLETIONS_PATH) {
    await send(response, {
      kind: "respond",
      status: STATUS_NOT_FOUND,
      text: "mock gateway: no route",
    });
    return;
  }
  if (request.headers.authorization !== `Bearer ${expectedApiKey}`) {
    await send(response, {
      kind: "respond",
      status: STATUS_UNAUTHORIZED,
      text: "mock gateway: wrong bearer key",
    });
    return;
  }
  const reply = remainingReplies.shift();
  if (reply === undefined) {
    // A test that sends more requests than it scripted should fail loudly, not hang.
    await send(response, {
      kind: "respond",
      status: STATUS_NOT_IMPLEMENTED,
      text: "mock gateway: no reply scripted",
    });
    return;
  }
  await send(response, resolveByMode(reply, body));
}

async function readText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not an error here: a test may want to see that the adapter sent something that is not JSON.
    return text;
  }
}

/** Picks the half of a `by-mode` reply that matches the request, however deeply they nest. */
function resolveByMode(reply: MockReply, body: unknown): MockReply {
  if (reply.kind !== "by-mode") {
    return reply;
  }
  return resolveByMode(asksForStream(body) ? reply.stream : reply.complete, body);
}

function asksForStream(body: unknown): boolean {
  return (
    typeof body === "object" && body !== null && (body as { stream?: unknown }).stream === true
  );
}

async function send(response: ServerResponse, reply: MockReply): Promise<void> {
  switch (reply.kind) {
    case "stall":
      return;
    case "by-mode":
      // resolveByMode ran first, so this cannot be reached with a by-mode reply.
      throw new Error("Mock gateway: unresolved by-mode reply");
    case "stream":
      await playStream(response, reply.steps);
      return;
    case "reset-mid-body":
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": ANNOUNCED_BODY_BYTES,
      });
      // Destroy only after the partial body is flushed, or the client may see no response at all.
      response.write(PARTIAL_BODY, () => {
        response.socket?.destroy();
      });
      return;
    case "respond": {
      const body = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
      const contentType = reply.text === undefined ? "application/json" : "text/plain";
      response.writeHead(reply.status, { "content-type": contentType, ...reply.headers });
      response.end(body);
    }
  }
}

/** Sends the headers at once, then runs the steps, and ends the answer unless a step says otherwise. */
async function playStream(response: ServerResponse, steps: readonly StreamStep[]): Promise<void> {
  response.writeHead(200, { "content-type": EVENT_STREAM_CONTENT_TYPE });
  response.flushHeaders();

  for (const step of steps) {
    if (response.destroyed) {
      return;
    }
    if ("write" in step) {
      await writeFlushed(response, step.write);
    } else if ("wait" in step) {
      await delay(step.wait);
    } else if ("stall" in step) {
      await closed(response);
      return;
    } else {
      response.destroy();
      return;
    }
  }
  response.end();
}

/** Resolves when the chunk left the process, so two writes are never merged into one segment. */
function writeFlushed(response: ServerResponse, chunk: string | Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    response.write(chunk, (error) => {
      if (error === null || error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function closed(response: ServerResponse): Promise<void> {
  if (response.destroyed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => response.once("close", resolve));
}
