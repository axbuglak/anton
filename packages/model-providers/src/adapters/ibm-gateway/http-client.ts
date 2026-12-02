import type { HeaderReader } from "./error-mapper.js";

export interface HttpPostRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Covers connecting, waiting and reading the body: aborting it ends the whole exchange. */
  readonly signal: AbortSignal;
}

export interface HttpPostResponse {
  readonly status: number;
  readonly headers: HeaderReader;
  /** The body, fully read. Treat it as untrusted: it may echo credentials. */
  readonly text: string;
}

export interface HttpStreamResponse {
  readonly status: number;
  readonly headers: HeaderReader;
  /**
   * The body as it arrives, read lazily by the consumer. Empty for a non-2xx status: the error
   * mapper never needs it. Leaving the iteration early closes the connection. Treat the chunks
   * as untrusted.
   */
  readonly body: AsyncIterable<Uint8Array>;
}

/**
 * The adapter's only way to reach the network (Adapter pattern over `fetch`), so tests can use a
 * mock server or a stub. Any HTTP status is a normal result. Only a failure to complete the
 * exchange throws.
 */
export interface HttpClient {
  post(request: HttpPostRequest): Promise<HttpPostResponse>;
  /**
   * Same rules as `post`, but resolves as soon as the response headers arrive. Failures while the
   * body is read surface from the body iterator, with the same error types as `post`.
   */
  openStream(request: HttpPostRequest): Promise<HttpStreamResponse>;
}

/**
 * The only facts kept about a failed exchange. The runtime's own error is dropped: its message can
 * quote the full URL (with credentials) or a rejected header value (the API key).
 */
export interface TransportFault {
  /** The error class name, for example `TypeError`. */
  readonly name: string;
  /** A short system code such as `ECONNRESET`, when the runtime gave one. */
  readonly code?: string;
}

/**
 * The exchange could not complete: DNS, refused or reset connection, or a body cut short. Not
 * thrown for an abort, which passes through unchanged so the caller can tell a deadline or a
 * cancellation apart from a network fault.
 */
export class HttpTransportError extends Error {
  declare readonly cause?: TransportFault;

  constructor(message: string, options: { readonly cause?: TransportFault } = {}) {
    super(message, options);
    this.name = "HttpTransportError";
  }
}

/** The body is larger than the client's cap. Nothing of it is kept. */
export class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Gateway response is larger than ${String(maxBytes)} bytes`);
    this.name = "ResponseTooLargeError";
  }
}
