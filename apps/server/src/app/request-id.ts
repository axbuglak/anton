import type { IncomingMessage } from "node:http";
import { prefixedUlid } from "../ids/prefixed-ulid.js";

export const REQUEST_ID_HEADER = "x-request-id";
const REQUEST_ID_PREFIX = "req";

// A caller-supplied ID ends up in every log line and in a response header, so only a narrow
// character set is accepted. Anything else is replaced, never sanitized.
const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Reuses a safe `x-request-id` from the caller (so one ID can span services), else mints one. */
export function resolveRequestId(request: Pick<IncomingMessage, "headers">): string {
  const supplied = request.headers[REQUEST_ID_HEADER];
  if (typeof supplied === "string" && SAFE_REQUEST_ID.test(supplied)) {
    return supplied;
  }
  return prefixedUlid(REQUEST_ID_PREFIX);
}
