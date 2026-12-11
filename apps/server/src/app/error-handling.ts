import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RepositoryError } from "@anton/domain";
import { MemoryIndexError } from "@anton/memory";
import { resolveApiError } from "../api/error-mapping.js";
import type { ValidationField } from "../api/validation.js";
import { SendMessageError } from "../application/index.js";
import { describeError } from "../application/log-fields.js";
import type { LogFields } from "../logging/logger.js";
import { REQUEST_ID_HEADER } from "./request-id.js";

export interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
    readonly fields?: readonly ValidationField[];
  };
}

const HTTP_NOT_FOUND = 404;
const HTTP_INTERNAL_SERVER_ERROR = 500;
const FIRST_CLIENT_ERROR = 400;
const FIRST_SERVER_ERROR = 500;

const CLIENT_ERROR_CODES: Readonly<Record<number, string>> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  413: "payload_too_large",
  414: "uri_too_long",
  415: "unsupported_media_type",
  429: "too_many_requests",
};
const FALLBACK_CLIENT_ERROR_CODE = "request_error";

const INTERNAL_ERROR_CODE = "internal_error";
// Never forward the real message of a server error: it can name tables, paths or keys.
const INTERNAL_ERROR_MESSAGE = "Internal server error";
const NOT_FOUND_MESSAGE = "Route not found";

// Fastify's own client-error messages can quote the request (V8's JSON.parse message includes a
// snippet of the body), so the text is fixed per status and Fastify's message is never forwarded.
const CLIENT_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  400: "The request is not valid.",
  401: "Authentication is required.",
  403: "Access is not allowed.",
  404: "Route not found",
  405: "Method not allowed.",
  408: "The request timed out.",
  413: "The request body is too large.",
  414: "The request URL is too long.",
  415: "The request content type is not supported.",
  429: "Too many requests.",
};
const FALLBACK_CLIENT_ERROR_MESSAGE = "The request could not be processed.";

function errorBody(
  code: string,
  message: string,
  requestId: string,
  fields?: readonly ValidationField[],
): ErrorBody {
  return { error: { code, message, requestId, ...(fields === undefined ? {} : { fields }) } };
}

/** The standard body for a client error status, with the fixed text for that status. */
export function clientErrorBody(status: number, requestId: string): ErrorBody {
  const code = CLIENT_ERROR_CODES[status] ?? FALLBACK_CLIENT_ERROR_CODE;
  const message = CLIENT_ERROR_MESSAGES[status] ?? FALLBACK_CLIENT_ERROR_MESSAGE;
  return errorBody(code, message, requestId);
}

/** Statuses that routes may answer with directly, instead of throwing. */
export type DirectErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503;

/** Fixed codes only, so a client can branch on them and no caller can invent one. */
export type DirectErrorCode =
  | "bad_request"
  | "unauthorized"
  | "too_many_requests"
  | "not_found"
  | "forbidden"
  | "run_not_found"
  | "replay_gap"
  | "sse_capacity"
  | "model_unavailable"
  | "memory_disabled"
  | "integration_disabled"
  | "push_disabled"
  | "push_endpoint_refused"
  | "push_limit_reached"
  | "push_endpoint_in_use";

/**
 * For errors a route detects before it hijacks the response. Same body as the error handler.
 * Callers pass fixed message strings, never text taken from a request or a provider.
 */
export function sendErrorResponse(
  reply: FastifyReply,
  request: FastifyRequest,
  status: DirectErrorStatus,
  code: DirectErrorCode,
  message: string,
): FastifyReply {
  return reply.status(status).send(errorBody(code, message, request.id));
}

// An application error with a code this version does not know still must not log its message.
function describeUnexpectedError(error: FastifyError): LogFields {
  if (
    error instanceof RepositoryError ||
    error instanceof SendMessageError ||
    error instanceof MemoryIndexError
  ) {
    return describeError(error);
  }
  return { err: error };
}

function isClientError(statusCode: number): boolean {
  return statusCode >= FIRST_CLIENT_ERROR && statusCode < FIRST_SERVER_ERROR;
}

/**
 * Errors Fastify raises before routing (bad URL, over-long path parameter) never reach the error
 * handler, and its own answer quotes the URL. This answers in the standard shape instead.
 * It runs without a route context, so the request ID header is set here, not by the `onSend` hook.
 */
export function answerFrameworkError(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const statusCode = error.statusCode ?? FIRST_CLIENT_ERROR;
  const status = isClientError(statusCode) ? statusCode : FIRST_CLIENT_ERROR;
  request.log.info({ statusCode: status, errorCode: error.code }, "client error");
  void reply
    .header(REQUEST_ID_HEADER, request.id)
    .status(status)
    .send(clientErrorBody(status, request.id));
}

/** Every error response, including unknown routes, uses the `{ error: { code, message, requestId } }` shape. */
export function registerErrorHandling(app: FastifyInstance): void {
  // Fastify types the handler's error as unknown, because anything can be thrown.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const resolved = resolveApiError(error);
    if (resolved !== undefined) {
      // Only the code or class name: the thrown message may carry an id or user content.
      request.log[resolved.logLevel](
        { statusCode: resolved.status, ...describeError(error) },
        "request rejected",
      );
      return reply
        .status(resolved.status)
        .send(errorBody(resolved.code, resolved.message, request.id, resolved.fields));
    }

    const statusCode = error.statusCode ?? HTTP_INTERNAL_SERVER_ERROR;

    if (isClientError(statusCode)) {
      request.log.info({ statusCode, errorCode: error.code }, "client error");
      return reply.status(statusCode).send(clientErrorBody(statusCode, request.id));
    }

    request.log.error(describeUnexpectedError(error), "request failed");
    return reply
      .status(HTTP_INTERNAL_SERVER_ERROR)
      .send(errorBody(INTERNAL_ERROR_CODE, INTERNAL_ERROR_MESSAGE, request.id));
  });

  app.setNotFoundHandler((request, reply) =>
    reply
      .status(HTTP_NOT_FOUND)
      .send(
        errorBody(CLIENT_ERROR_CODES[HTTP_NOT_FOUND] ?? "not_found", NOT_FOUND_MESSAGE, request.id),
      ),
  );
}
