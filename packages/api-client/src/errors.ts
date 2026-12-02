import { abortable } from "./abortable.js";
import { apiErrorBodySchema } from "@anton/shared";
import type { ApiErrorCode, ApiErrorField } from "@anton/shared";

const MAX_ERROR_BODY_BYTES = 16_384;
const HTTP_GONE = 410;

// Messages are fixed on purpose: server text is never echoed into an error, so it cannot reach
// a log line or the UI by accident. Callers switch on `code`, `status` or `kind`.

/** The server answered with its standard error envelope. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly requestId: string;
  readonly fields: readonly ApiErrorField[] | undefined;

  constructor(details: {
    readonly code: ApiErrorCode;
    readonly status: number;
    readonly requestId: string;
    readonly fields?: readonly ApiErrorField[] | undefined;
  }) {
    super("The API returned an error");
    this.name = "ApiError";
    this.code = details.code;
    this.status = details.status;
    this.requestId = details.requestId;
    this.fields = details.fields;
  }
}

/** 410: the requested events are no longer buffered. The client must reload from history. */
export class ReplayGapError extends ApiError {
  constructor(details: ConstructorParameters<typeof ApiError>[0]) {
    super(details);
    this.name = "ReplayGapError";
  }
}

export type UnexpectedResponseKind = "no_error_envelope" | "invalid_body";

/** The response is not what the contract allows: no error envelope, or a body that fails its schema. */
export class UnexpectedResponseError extends Error {
  readonly status: number;
  readonly kind: UnexpectedResponseKind;

  constructor(status: number, kind: UnexpectedResponseKind, options?: ErrorOptions) {
    super("The API returned an unexpected response", options);
    this.name = "UnexpectedResponseError";
    this.status = status;
    this.kind = kind;
  }
}

/** The request never produced a response: connection failure or request timeout. */
export class NetworkError extends Error {
  constructor(options?: ErrorOptions) {
    super("The API could not be reached", options);
    this.name = "NetworkError";
  }
}

/** The event stream could not be re-established within the reconnect limits. */
export class StreamAbandonedError extends Error {
  constructor(options?: ErrorOptions) {
    super("The event stream was abandoned after repeated failures", options);
    this.name = "StreamAbandonedError";
  }
}

/** The event stream broke the SSE or event contract. */
export class StreamProtocolError extends Error {
  constructor(options?: ErrorOptions) {
    super("The event stream violated the protocol", options);
    this.name = "StreamProtocolError";
  }
}

async function readBoundedText(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (response.body === null) {
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let received = 0;
  try {
    for (;;) {
      const chunk = await (signal === undefined
        ? reader.read()
        : abortable(() => reader.read(), signal));
      if (chunk.done) {
        return text + decoder.decode();
      }
      received += chunk.value.byteLength;
      if (received > MAX_ERROR_BODY_BYTES) {
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function parseJson(text: string | null): unknown {
  if (text === null) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Maps a non-success response to a typed error. The body is read with a size bound and never
 * echoed. A read failure, also an abort of `signal`, yields `no_error_envelope`: the caller that
 * passes a signal checks it afterwards.
 */
export async function errorFromResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<ApiError | UnexpectedResponseError> {
  const parsed = apiErrorBodySchema.safeParse(parseJson(await readBoundedText(response, signal)));
  if (!parsed.success) {
    return new UnexpectedResponseError(response.status, "no_error_envelope");
  }
  const { code, requestId, fields } = parsed.data.error;
  const details = { code, status: response.status, requestId, fields };
  if (response.status === HTTP_GONE && code === "replay_gap") {
    return new ReplayGapError(details);
  }
  return new ApiError(details);
}
