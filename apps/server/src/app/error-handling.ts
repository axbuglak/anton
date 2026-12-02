import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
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
  415: "unsupported_media_type",
  429: "too_many_requests",
};
const FALLBACK_CLIENT_ERROR_CODE = "request_error";

const INTERNAL_ERROR_CODE = "internal_error";
// Never forward the real message of a server error: it can name tables, paths or keys.
const INTERNAL_ERROR_MESSAGE = "Internal server error";
const NOT_FOUND_MESSAGE = "Route not found";

function errorBody(code: string, message: string, requestId: string): ErrorBody {
  return { error: { code, message, requestId } };
}

/** Statuses that routes may answer with directly, instead of throwing. */
export type DirectErrorStatus = 400 | 404 | 410 | 503;

/** Fixed codes only, so a client can branch on them and no caller can invent one. */
export type DirectErrorCode = "bad_request" | "run_not_found" | "replay_gap" | "sse_capacity";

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

function isClientError(statusCode: number): boolean {
  return statusCode >= FIRST_CLIENT_ERROR && statusCode < FIRST_SERVER_ERROR;
}

/** Every error response, including unknown routes, uses the `{ error: { code, message, requestId } }` shape. */
export function registerErrorHandling(app: FastifyInstance): void {
  // Fastify types the handler's error as unknown, because anything can be thrown.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode ?? HTTP_INTERNAL_SERVER_ERROR;

    if (isClientError(statusCode)) {
      request.log.info({ statusCode, errorCode: error.code }, "client error");
      const code = CLIENT_ERROR_CODES[statusCode] ?? FALLBACK_CLIENT_ERROR_CODE;
      return reply.status(statusCode).send(errorBody(code, error.message, request.id));
    }

    request.log.error({ err: error }, "request failed");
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
