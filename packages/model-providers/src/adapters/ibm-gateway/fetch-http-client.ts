import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type {
  HttpClient,
  HttpPostRequest,
  HttpPostResponse,
  HttpStreamResponse,
  TransportFault,
} from "./http-client.js";

export type FetchFunction = typeof fetch;

/** A chat completion is far smaller. The cap stops a faulty or hostile endpoint filling memory. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const MAX_ERROR_CODE_LENGTH = 32;
const ERROR_CODE_PATTERN = /^[A-Z0-9_]+$/;

export interface FetchHttpClientOptions {
  readonly fetch?: FetchFunction;
  /** Injectable so a test does not have to stream 16 MiB. */
  readonly maxResponseBytes?: number;
}

/** An `HttpClient` on the global `fetch`. No vendor SDK, so the wire stays under our control. */
export function createFetchHttpClient(options: FetchHttpClientOptions = {}): HttpClient {
  const fetchImplementation = options.fetch ?? fetch;
  const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;

  function send(request: HttpPostRequest): Promise<Response> {
    return fetchImplementation(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      // The request carries the bearer key, so a redirect is never followed. "manual" returns
      // the 3xx as a plain result, which the error mapper turns into a fixed-message error;
      // "error" would throw a generic network failure that looks retryable.
      redirect: "manual",
    });
  }

  return {
    async post(request: HttpPostRequest): Promise<HttpPostResponse> {
      try {
        const response = await send(request);
        // Read inside the try: a reset mid-body and the deadline must both be handled here.
        const text = await readTextWithCap(response, maxBytes);
        return { status: response.status, headers: response.headers, text };
      } catch (error) {
        throw toThrownError(error, request.signal);
      }
    },

    async openStream(request: HttpPostRequest): Promise<HttpStreamResponse> {
      try {
        const response = await send(request);
        const { status, headers } = response;
        if (!isSuccess(status)) {
          // The error mapper needs only status and headers, so the body is never read or copied.
          await response.body?.cancel();
          return { status, headers, body: EMPTY_BODY };
        }
        return { status, headers, body: streamBodyWithCap(response, request.signal, maxBytes) };
      } catch (error) {
        throw toThrownError(error, request.signal);
      }
    },
  };
}

const EMPTY_BODY: AsyncIterable<Uint8Array> = {
  async *[Symbol.asyncIterator]() {
    // yields nothing
  },
};

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** An abort and an oversize body pass through unchanged. Anything else is a transport fault. */
function toThrownError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted || error instanceof ResponseTooLargeError) {
    return error;
  }
  return toTransportError(error);
}

/** Raw errors: the callers decide how a failure is reported. */
async function* capBody(response: Response, maxBytes: number): AsyncGenerator<Uint8Array> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError(maxBytes);
  }
  if (response.body === null) {
    return;
  }
  let receivedBytes = 0;
  // Leaving this loop early (a consumer `return()` or a throw) cancels the stream and closes the
  // socket. An explicit cancel() would throw: the body is locked while it is iterated.
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    receivedBytes += chunk.byteLength;
    if (receivedBytes > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    yield chunk;
  }
}

async function* streamBodyWithCap(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  try {
    yield* capBody(response, maxBytes);
  } catch (error) {
    throw toThrownError(error, signal);
  }
}

async function readTextWithCap(response: Response, maxBytes: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of capBody(response, maxBytes)) {
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function toTransportError(error: unknown): HttpTransportError {
  return new HttpTransportError("Network request to the gateway failed", {
    cause: toTransportFault(error),
  });
}

/** Whitelist only: the runtime's message and stack may quote the URL or a header value. */
function toTransportFault(error: unknown): TransportFault {
  if (!(error instanceof Error)) {
    return { name: "UnknownError" };
  }
  const code = shortCode(error.cause) ?? shortCode(error);
  return code === undefined ? { name: error.name } : { name: error.name, code };
}

function shortCode(source: unknown): string | undefined {
  if (typeof source !== "object" || source === null || !("code" in source)) {
    return undefined;
  }
  const { code } = source;
  const isShortCode =
    typeof code === "string" &&
    code.length <= MAX_ERROR_CODE_LENGTH &&
    ERROR_CODE_PATTERN.test(code);
  return isShortCode ? code : undefined;
}
