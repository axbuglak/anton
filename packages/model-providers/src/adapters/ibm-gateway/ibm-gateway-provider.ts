import {
  CancelledError,
  MalformedResponseError,
  ProviderError,
  TimeoutError,
  UnavailableError,
  UnsupportedCapabilityError,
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
import { assertValidGatewaySettings } from "./config.js";
import type { IbmGatewayConfig } from "./config.js";
import { mapHttpFailure } from "./error-mapper.js";
import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type { HttpClient, HttpPostResponse } from "./http-client.js";
import { toChatCompletionRequest } from "./request-mapper.js";
import { COST_HEADER_NAME, fromChatCompletion } from "./response-mapper.js";
import { withRetry } from "./retry.js";
import type { RetryOptions, Sleep } from "./retry.js";

export const IBM_GATEWAY_PROVIDER_ID = "ibm-gateway";

/** `GET /v1/models` lists `max_input_tokens: 1000000` for `claude-sonnet-5-5` (ADR-0007). */
export const IBM_GATEWAY_CONTEXT_LENGTH = 1_000_000;

/**
 * ADR-0007 verified streaming, tools, parallel tools, structured output and image input on the
 * gateway, but this adapter maps text only (P1-04). Each flag turns on in the PRD that maps it:
 * streaming in P1-05, tools in P1-06. Reporting them as true earlier would let a request through
 * that the adapter cannot send.
 */
export const IBM_GATEWAY_CAPABILITIES: ModelCapabilities = {
  streaming: false,
  toolCalling: false,
  parallelToolCalls: false,
  structuredOutput: false,
  imageInput: false,
  audioInput: false,
  audioOutput: false,
  cancellation: true,
  contextLength: IBM_GATEWAY_CONTEXT_LENGTH,
};

const CHAT_COMPLETIONS_PATH = "/v1/chat/completions";
const TRAILING_SLASHES = /\/+$/;
const TIMEOUT_ERROR_NAME = "TimeoutError";

/**
 * The only logging seam of the adapter: one event per HTTP attempt. It carries identifiers,
 * status and latency, never a body, prompt or key.
 */
export interface CallEvent {
  readonly providerId: string;
  readonly model: string;
  readonly status?: number;
  readonly errorKind?: string;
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
 * Non-streaming text only. Pure mappers do the translation, `HttpClient` the I/O, and
 * `withRetry` the bounded retry, so this class only composes them and normalizes failures.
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
    assertSupported(this.id, request);
    const { signal } = options;
    if (signal?.aborted === true) {
      throw new CancelledError("Request was cancelled before it was sent");
    }

    const body = JSON.stringify(toChatCompletionRequest(request, this.#config.model));
    let attempt = 0;
    return withRetry(
      () => {
        attempt += 1;
        return this.#attempt(body, attempt, signal);
      },
      this.#config.retry,
      retryOptions(signal, this.#deps),
    );
  }

  // Streaming arrives in P1-05. An async generator like every other stream (the fake included), so
  // the refusal surfaces when iteration starts and nothing is sent.
  // eslint-disable-next-line @typescript-eslint/require-await, require-yield -- P1-05 fills this in
  async *stream(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
    assertRequestSupported(this.id, IBM_GATEWAY_CAPABILITIES, request, "stream");
  }

  /** One full try: HTTP call, status check and mapping. Always throws a `ProviderError`. */
  async #attempt(
    body: string,
    attempt: number,
    callerSignal: AbortSignal | undefined,
  ): Promise<ModelResponse> {
    const startedAt = performance.now();
    let status: number | undefined;
    let result: ModelResponse;
    try {
      const response = await this.#post(body, callerSignal);
      status = response.status;
      result = toModelResponse(response);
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
    return this.#deps.http.post({
      url: this.#url,
      headers: {
        Authorization: `Bearer ${this.#config.apiKey}`,
        "Content-Type": "application/json",
      },
      body,
      signal: callerSignal === undefined ? deadline : AbortSignal.any([callerSignal, deadline]),
    });
  }

  #report(details: {
    readonly attempt: number;
    readonly startedAt: number;
    readonly status: number | undefined;
    readonly errorKind?: string;
  }): void {
    const event: CallEvent = {
      providerId: this.id,
      model: this.#config.model,
      attempt: details.attempt,
      latencyMs: Math.round(performance.now() - details.startedAt),
      ...(details.status === undefined ? {} : { status: details.status }),
      ...(details.errorKind === undefined ? {} : { errorKind: details.errorKind }),
    };
    try {
      this.#deps.onCall?.(event);
    } catch {
      // The one deliberate swallow: logging must never change the outcome of a model call, and
      // the callback's error could quote anything, so it is neither rethrown nor kept.
    }
  }
}

function retryOptions(signal: AbortSignal | undefined, deps: IbmGatewayDependencies): RetryOptions {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    ...(deps.random === undefined ? {} : { random: deps.random }),
  };
}

function assertSupported(providerId: string, request: ModelRequest): void {
  assertRequestSupported(providerId, IBM_GATEWAY_CAPABILITIES, request, "generate");
  if (carriesToolTraffic(request)) {
    throw new UnsupportedCapabilityError(providerId, "toolCalling");
  }
}

/** Tool results and assistant tool calls in the history need tool calling just as `tools` does. */
function carriesToolTraffic(request: ModelRequest): boolean {
  return request.messages.some(
    (message) =>
      message.role === "tool" || (message.role === "assistant" && message.toolCalls.length > 0),
  );
}

function toModelResponse(response: HttpPostResponse): ModelResponse {
  if (response.status < 200 || response.status >= 300) {
    throw mapHttpFailure(response.status, response.headers);
  }
  return fromChatCompletion(parseJson(response.text), response.headers.get(COST_HEADER_NAME));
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
