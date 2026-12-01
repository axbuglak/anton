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
  | { readonly kind: "reset-mid-body" };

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

  const server = createServer((request, response) => {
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
    dispose: () => stop(server),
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
    send(response, { kind: "respond", status: STATUS_NOT_FOUND, text: "mock gateway: no route" });
    return;
  }
  if (request.headers.authorization !== `Bearer ${expectedApiKey}`) {
    send(response, {
      kind: "respond",
      status: STATUS_UNAUTHORIZED,
      text: "mock gateway: wrong bearer key",
    });
    return;
  }
  const reply = remainingReplies.shift();
  if (reply === undefined) {
    // A test that sends more requests than it scripted should fail loudly, not hang.
    send(response, {
      kind: "respond",
      status: STATUS_NOT_IMPLEMENTED,
      text: "mock gateway: no reply scripted",
    });
    return;
  }
  send(response, reply);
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

function send(response: ServerResponse, reply: MockReply): void {
  switch (reply.kind) {
    case "stall":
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
