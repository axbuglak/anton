import { STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import { prefixedUlid } from "../ids/prefixed-ulid.js";
import { clientErrorBody } from "./error-handling.js";
import { REQUEST_ID_HEADER } from "./request-id.js";

const REQUEST_ID_PREFIX = "req";
const HTTP_BAD_REQUEST = 400;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_HEADER_TOO_LARGE = 431;

interface ConnectionError extends Error {
  readonly code?: string;
}

function statusFor(error: ConnectionError): number {
  if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") {
    return HTTP_REQUEST_TIMEOUT;
  }
  return error.code === "HPE_HEADER_OVERFLOW" ? HTTP_HEADER_TOO_LARGE : HTTP_BAD_REQUEST;
}

/**
 * Node answers a request it could not parse (oversized headers, a malformed request line, a
 * stalled request) before Fastify sees it, and Fastify's default answer is its own JSON shape.
 * This writes the standard error body instead, with a fresh request ID, then closes the socket.
 * The error is never logged with its message, which can quote the bytes the client sent.
 */
export function handleClientError(error: ConnectionError, socket: Socket): void {
  // A reset connection has nobody left to answer.
  if (error.code === "ECONNRESET" || socket.destroyed) {
    return;
  }
  const status = statusFor(error);
  const requestId = prefixedUlid(REQUEST_ID_PREFIX);
  const body = JSON.stringify(clientErrorBody(status, requestId));
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? "Client Error"}\r\n` +
        `${REQUEST_ID_HEADER}: ${requestId}\r\n` +
        "Content-Type: application/json\r\n" +
        `Content-Length: ${String(Buffer.byteLength(body))}\r\n` +
        "Connection: close\r\n\r\n" +
        body,
    );
  }
  socket.destroy();
}
