import {
  ApiError,
  NetworkError,
  StreamProtocolError,
  UnexpectedResponseError,
  errorFromResponse,
} from "../errors.js";
import { abortable } from "../abortable.js";
import { RetryableStreamFailure } from "./failures.js";
import type { SseDeps } from "./types.js";

const EVENT_STREAM_TYPE = "text/event-stream";
const HTTP_BAD_GATEWAY = 502;
const HTTP_SERVICE_UNAVAILABLE = 503;
const HTTP_GATEWAY_TIMEOUT = 504;
const TEMPORARY_API_CODES: ReadonlySet<string> = new Set(["sse_capacity", "shutting_down"]);
const PROXY_STATUSES: ReadonlySet<number> = new Set([
  HTTP_BAD_GATEWAY,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_GATEWAY_TIMEOUT,
]);

/**
 * What a failed fetch or read means. An abort keeps its reason: the caller's own reason, or the
 * idle timeout's marker. Anything else is a transport failure worth retrying.
 */
export function asTransportFailure(error: unknown, connection: AbortSignal): unknown {
  if (connection.aborted) {
    return connection.reason;
  }
  return new RetryableStreamFailure({ cause: new NetworkError({ cause: error }) });
}

function isEventStream(response: Response): boolean {
  const contentType = response.headers.get("content-type") ?? "";
  return contentType.toLowerCase().startsWith(EVENT_STREAM_TYPE);
}

// A full or restarting backend is temporary, and so is a proxy answering for a backend that is
// down (502, 503 or 504 without the API's own envelope). Every other answer (404, 400, 410, a
// 500, ...) will not change by retrying.
function isTemporary(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === HTTP_SERVICE_UNAVAILABLE && TEMPORARY_API_CODES.has(error.code);
  }
  return error instanceof UnexpectedResponseError && PROXY_STATUSES.has(error.status);
}

async function failureFromResponse(response: Response, connection: AbortSignal): Promise<unknown> {
  const error = await abortable(() => errorFromResponse(response), connection);
  return isTemporary(error) ? new RetryableStreamFailure({ cause: error }) : error;
}

async function fetchResponse(
  deps: SseDeps,
  path: string,
  lastSeq: number,
  connection: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = { Accept: EVENT_STREAM_TYPE };
  if (lastSeq > 0) {
    headers["Last-Event-ID"] = String(lastSeq);
  }
  try {
    return await abortable(
      () => deps.fetch(`${deps.baseUrl}${path}`, { method: "GET", headers, signal: connection }),
      connection,
    );
  } catch (error) {
    throw asTransportFailure(error, connection);
  }
}

/** Opens one connection and returns its body, or throws the typed reason it could not. */
export async function openStream(
  deps: SseDeps,
  path: string,
  lastSeq: number,
  connection: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetchResponse(deps, path, lastSeq, connection);
  if (!response.ok) {
    throw await failureFromResponse(response, connection);
  }
  if (response.body === null || !isEventStream(response)) {
    // Nothing is read from a body this client rejects. A failed cancel changes nothing.
    await response.body?.cancel().catch(() => undefined);
    throw new StreamProtocolError();
  }
  return response.body;
}
