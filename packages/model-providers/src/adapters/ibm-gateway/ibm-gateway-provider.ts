import {
  CancelledError,
  MalformedResponseError,
  ProviderError,
  TimeoutError,
  UnavailableError,
  assertRequestSupported,
} from "../../contracts/index.js";
import type {
  GenerateOptions,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../contracts/index.js";
import { DEFAULT_MAX_STREAM_DURATION_MS, assertValidGatewaySettings } from "./config.js";
import type { IbmGatewayConfig } from "./config.js";
import { mapHttpFailure } from "./error-mapper.js";
import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type { HttpClient, HttpPostRequest, HttpPostResponse } from "./http-client.js";
import { TIMEOUT_ERROR_NAME, createAttemptGuard } from "./idle-watchdog.js";
import type { AttemptGuard } from "./idle-watchdog.js";
import { toChatCompletionRequest } from "./request-mapper.js";
import type { RequestMappingOptions } from "./request-mapper.js";
import { COST_HEADER_NAME, fromChatCompletion } from "./response-mapper.js";
import { withRetry } from "./retry.js";
import type { RetryOptions, Sleep } from "./retry.js";
import {
  assertEventStreamResponse,
  readStreamEvents,
  throwIfCancelled,
  toStreamError,
} from "./stream-reader.js";
import { createToolNameTable } from "./tool-name-mapper.js";
import type { ToolNameTable } from "./tool-name-mapper.js";

export const IBM_GATEWAY_PROVIDER_ID = "ibm-gateway";

/** `GET /v1/models` lists `max_input_tokens: 1000000` for `claude-sonnet-5-5` (ADR-0007). */
export const IBM_GATEWAY_CONTEXT_LENGTH = 1_000_000;

/**
 * ADR-0007 verified streaming, tools, parallel tools, structured output and image input on the
 * gateway. The adapter maps text (P1-04), streaming (P1-05), and tool calls, parallel tool calls and
 * structured output (P1-06, ADR-0010). `imageInput` stays false although the gateway accepts images:
 * a canonical image part carries only a reference, and there is no resolver to turn it into bytes
 * yet, so `assertRequestSupported` refuses images before anything is sent.
 */
export const IBM_GATEWAY_CAPABILITIES: ModelCapabilities = {
  streaming: true,
  toolCalling: true,
  parallelToolCalls: true,
  structuredOutput: true,
  imageInput: false,
  audioInput: false,
  audioOutput: false,
  cancellation: true,
  contextLength: IBM_GATEWAY_CONTEXT_LENGTH,
};

const CHAT_COMPLETIONS_PATH = "/v1/chat/completions";
const TRAILING_SLASHES = /\/+$/;

/**
 * The only logging seam of the adapter: one event per HTTP attempt, plus one when a stream that
 * started (2xx headers accepted) ends, with its total latency and final attempt number. A failed
 * open is reported once, by its attempt. It carries identifiers, status and latency, never a body,
 * prompt or key.
 */
export interface CallEvent {
  readonly providerId: string;
  readonly model: string;
  readonly status?: number;
  readonly errorKind?: string;
  /**
   * Set on a stream's end event when the answer completed but closing the connection failed. Non-fatal:
   * the caller still got `done`, so it is recorded here and never as an error event.
   */
  readonly cleanupFailed?: true;
  readonly latencyMs: number;
  /** 1 for the first try, 2 for the first retry, and so on. */
  readonly attempt: number;
}

export interface IbmGatewayDependencies {
  readonly http: HttpClient;
  /** Injected so tests do not wait between retries. */
  readonly sleep?: Sleep;
  /** Injected for deterministic retry jitter. */
  readonly random?: () => number;
  readonly onCall?: (event: CallEvent) => void;
}

/**
 * `ModelProvider` for the IBM gateway on the OpenAI chat-completions protocol (ADR-0007).
 * Text, tool calls and structured output, with and without streaming. Pure mappers do the
 * translation, `HttpClient` the I/O, and `withRetry` the bounded retry, so this class only composes
 * them and normalizes failures.
 */
export class IbmGatewayProvider implements ModelProvider {
  readonly id = IBM_GATEWAY_PROVIDER_ID;
  readonly #config: IbmGatewayConfig;
  readonly #deps: IbmGatewayDependencies;
  readonly #url: string;

  /** @throws IbmGatewayConfigError when the base URL or key would make `fetch` echo a secret. */
  constructor(config: IbmGatewayConfig, deps: IbmGatewayDependencies) {
    assertValidGatewaySettings(config);
    this.#config = config;
    this.#deps = deps;
    this.#url = `${config.baseUrl.replace(TRAILING_SLASHES, "")}${CHAT_COMPLETIONS_PATH}`;
  }

  getCapabilities(): Promise<ModelCapabilities> {
    return Promise.resolve({ ...IBM_GATEWAY_CAPABILITIES });
  }

  async generate(request: ModelRequest, options: GenerateOptions = {}): Promise<ModelResponse> {
    assertRequestSupported(this.id, IBM_GATEWAY_CAPABILITIES, request, "generate");
    const { signal } = options;
    if (signal?.aborted === true) {
      throw new CancelledError("Request was cancelled before it was sent");
    }

    const table = createToolNameTable(request);
    const body = this.#encodeBody(request, table);
    let attempt = 0;
    return withRetry(
      () => {
        attempt += 1;
        return this.#attempt(body, table, attempt, signal);
      },
      this.#config.retry,
      retryOptions(signal, this.#deps),
    );
  }

  /**
   * An async generator, so every refusal before sending (an unsupported capability, a bad tool name,
   * a request that cannot be mapped) surfaces when iteration starts, as in the fake. After that it
   * never throws: it yields exactly one terminal event, `done` or `error`, then ends.
   */
  async *stream(
    request: ModelRequest,
    options: GenerateOptions = {},
  ): AsyncGenerator<ModelStreamEvent> {
    assertRequestSupported(this.id, IBM_GATEWAY_CAPABILITIES, request, "stream");
    const table = createToolNameTable(request);
    const body = this.#encodeBody(request, table, { stream: true });
    const { signal } = options;
    const call: StreamCall = { startedAt: performance.now(), attempt: 0, ended: false };
    // Manual iteration, not `for await`: a consumer `return()` at a yield must reach only `finally`.
    // With `for await`, closing the inner stream could throw (an aborted body) into the `catch` below
    // and yield an `error` after the consumer asked to stop.
    const events = this.#streamEvents(body, table, signal, call);
    let terminalYielded = false;
    try {
      for (let next = await events.next(); next.done !== true; next = await events.next()) {
        terminalYielded = next.value.type === "done";
        yield next.value;
      }
    } catch (error) {
      const providerError = toStreamError(error, call.guard, signal);
      // Before the yield: a consumer that stops reading at the terminal event must not leave the
      // guard's timer and listener behind.
      this.#endStream(call, providerError.kind);
      // Nothing may follow a terminal event. The reader disposes the guard before `done`, so this
      // is defense in depth.
      if (!terminalYielded) {
        yield { type: "error", error: providerError };
      }
    } finally {
      await closeEvents(events, call);
      this.#endStream(call);
    }
  }

  #encodeBody(
    request: ModelRequest,
    table: ToolNameTable,
    options?: RequestMappingOptions,
  ): string {
    return JSON.stringify(toChatCompletionRequest(request, this.#config.model, table, options));
  }

  /** Releases the attempt guard and reports a started stream once, whichever path ends it first. */
  #endStream(call: StreamCall, errorKind?: string): void {
    if (call.ended) {
      return;
    }
    call.ended = true;
    call.guard?.dispose();
    // A stream that never started was reported by its failed attempt (or sent nothing at all).
    if (call.guard === undefined) {
      return;
    }
    this.#report({
      attempt: call.attempt,
      startedAt: call.startedAt,
      status: call.status,
      ...(errorKind === undefined ? {} : { errorKind }),
      ...(call.cleanupFailed ? { cleanupFailed: true as const } : {}),
    });
  }

  async *#streamEvents(
    body: string,
    table: ToolNameTable,
    signal: AbortSignal | undefined,
    call: StreamCall,
  ): AsyncGenerator<ModelStreamEvent> {
    throwIfCancelled(signal);
    // Retry covers only the open phase. Once the headers have arrived, text may already be on its
    // way to the caller, so a later failure is reported, never replayed.
    const opened = await withRetry(
      () => {
        call.attempt += 1;
        call.status = undefined;
        return this.#openAttempt(body, call, signal);
      },
      this.#config.retry,
      retryOptions(signal, this.#deps),
    );
    call.guard = opened.guard;
    yield* readStreamEvents(opened.body, opened.guard, signal, table, () => {
      call.cleanupFailed = true;
    });
  }

  /** One try at opening the stream: request through the headers. Always throws a `ProviderError`. */
  async #openAttempt(
    body: string,
    call: StreamCall,
    callerSignal: AbortSignal | undefined,
  ): Promise<OpenedStream> {
    const startedAt = performance.now();
    const guard = createAttemptGuard(callerSignal, {
      idleMs: this.#config.timeoutMs,
      totalMs: this.#config.maxStreamDurationMs ?? DEFAULT_MAX_STREAM_DURATION_MS,
    });
    // Lets a rejected answer be closed: its unread body would otherwise keep the connection open.
    const closer = new AbortController();
    try {
      const response = await this.#deps.http.openStream(
        this.#request(body, AbortSignal.any([guard.signal, closer.signal])),
      );
      call.status = response.status;
      assertEventStreamResponse(response);
      // The headers are the first sign of life. The idle limit now applies to the first chunk.
      guard.reset();
      return { guard, body: response.body };
    } catch (error) {
      closer.abort();
      guard.dispose();
      const providerError = toStreamError(error, guard, callerSignal);
      this.#report({
        attempt: call.attempt,
        startedAt,
        status: call.status,
        errorKind: providerError.kind,
      });
      throw providerError;
    }
  }

  /** One full try: HTTP call, status check and mapping. Always throws a `ProviderError`. */
  async #attempt(
    body: string,
    table: ToolNameTable,
    attempt: number,
    callerSignal: AbortSignal | undefined,
  ): Promise<ModelResponse> {
    const startedAt = performance.now();
    let status: number | undefined;
    let result: ModelResponse;
    try {
      const response = await this.#post(body, callerSignal);
      status = response.status;
      result = toModelResponse(response, table);
    } catch (error) {
      const providerError = toProviderError(error, callerSignal);
      this.#report({ attempt, status, startedAt, errorKind: providerError.kind });
      throw providerError;
    }
    // Outside the try: a failing log callback must not turn a good answer into an error.
    this.#report({ attempt, status, startedAt });
    return result;
  }

  #post(body: string, callerSignal: AbortSignal | undefined): Promise<HttpPostResponse> {
    const deadline = AbortSignal.timeout(this.#config.timeoutMs);
    return this.#deps.http.post(
      this.#request(
        body,
        callerSignal === undefined ? deadline : AbortSignal.any([callerSignal, deadline]),
      ),
    );
  }

  #request(body: string, signal: AbortSignal): HttpPostRequest {
    return {
      url: this.#url,
      headers: {
        Authorization: `Bearer ${this.#config.apiKey}`,
        "Content-Type": "application/json",
      },
      body,
      signal,
    };
  }

  #report(details: {
    readonly attempt: number;
    readonly startedAt: number;
    readonly status?: number | undefined;
    readonly errorKind?: string;
    readonly cleanupFailed?: true;
  }): void {
    const event: CallEvent = {
      providerId: this.id,
      model: this.#config.model,
      attempt: details.attempt,
      latencyMs: Math.round(performance.now() - details.startedAt),
      ...(details.status === undefined ? {} : { status: details.status }),
      ...(details.errorKind === undefined ? {} : { errorKind: details.errorKind }),
      ...(details.cleanupFailed === true ? { cleanupFailed: true as const } : {}),
    };
    try {
      this.#deps.onCall?.(event);
    } catch {
      // The one deliberate swallow: logging must never change the outcome of a model call, and
      // the callback's error could quote anything, so it is neither rethrown nor kept.
    }
  }
}

/** What the stream's final report needs. `guard` is the one of the attempt that got the headers. */
interface StreamCall {
  readonly startedAt: number;
  attempt: number;
  status?: number | undefined;
  /** Set once the headers were accepted: a stream that has no guard here never started. */
  guard?: AttemptGuard;
  cleanupFailed?: boolean;
  ended: boolean;
}

interface OpenedStream {
  readonly guard: AttemptGuard;
  readonly body: AsyncIterable<Uint8Array>;
}

/**
 * Stops the inner event stream when the consumer leaves early. A failure to close the connection
 * is non-fatal (the consumer already decided to stop), so it is recorded for the end event instead
 * of being thrown from `return()`.
 */
async function closeEvents(
  events: AsyncGenerator<ModelStreamEvent>,
  call: StreamCall,
): Promise<void> {
  try {
    await events.return(undefined);
  } catch {
    call.cleanupFailed = true;
  }
}

function retryOptions(signal: AbortSignal | undefined, deps: IbmGatewayDependencies): RetryOptions {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    ...(deps.random === undefined ? {} : { random: deps.random }),
  };
}

function toModelResponse(response: HttpPostResponse, table: ToolNameTable): ModelResponse {
  if (response.status < 200 || response.status >= 300) {
    throw mapHttpFailure(response.status, response.headers);
  }
  return fromChatCompletion(
    parseJson(response.text),
    response.headers.get(COST_HEADER_NAME),
    table,
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // No cause: a SyntaxError message quotes a slice of the body, which may echo a credential.
    throw new MalformedResponseError("Gateway response is not valid JSON");
  }
}

/**
 * Normalizes whatever an attempt threw. The caller's signal is checked first, because an aborted
 * caller also aborts the combined signal and must not be reported as a timeout.
 */
function toProviderError(error: unknown, callerSignal: AbortSignal | undefined): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (callerSignal?.aborted === true) {
    return new CancelledError("Request was cancelled");
  }
  if (error instanceof Error && error.name === TIMEOUT_ERROR_NAME) {
    return new TimeoutError("Gateway did not answer within the timeout");
  }
  if (error instanceof ResponseTooLargeError) {
    return new MalformedResponseError("Gateway response exceeds the size limit");
  }
  if (error instanceof HttpTransportError) {
    return new UnavailableError("Could not reach the gateway", { cause: error });
  }
  // An unexpected throw from an injected client. It becomes a typed error, but is not kept as the
  // cause: an unknown error could carry a response body or the key in its message.
  return new MalformedResponseError("Unexpected failure while calling the gateway");
}
