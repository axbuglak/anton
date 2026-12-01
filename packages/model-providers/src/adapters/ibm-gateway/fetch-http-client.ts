import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type {
  HttpClient,
  HttpPostRequest,
  HttpPostResponse,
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
  return {
    async post(request: HttpPostRequest): Promise<HttpPostResponse> {
      try {
        const response = await fetchImplementation(request.url, {
          method: "POST",
          headers: request.headers,
          body: request.body,
          signal: request.signal,
          // The request carries the bearer key, so a redirect is never followed. "manual" returns
          // the 3xx as a plain result, which the error mapper turns into a fixed-message error;
          // "error" would throw a generic network failure that looks retryable.
          redirect: "manual",
        });
        // Read inside the try: a reset mid-body and the deadline must both be handled here.
        const text = await readTextWithCap(response, maxBytes);
        return { status: response.status, headers: response.headers, text };
      } catch (error) {
        if (request.signal.aborted || error instanceof ResponseTooLargeError) {
          throw error;
        }
        throw toTransportError(error);
      }
    },
  };
}

async function readTextWithCap(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError(maxBytes);
  }
  if (response.body === null) {
    return "";
  }

  const decoder = new TextDecoder();
  let text = "";
  let receivedBytes = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    receivedBytes += chunk.byteLength;
    if (receivedBytes > maxBytes) {
      // Leaving the loop cancels the stream. An explicit cancel() would throw: it is locked here.
      throw new ResponseTooLargeError(maxBytes);
    }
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
