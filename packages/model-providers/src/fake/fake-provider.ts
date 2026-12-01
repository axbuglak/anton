import { assistantMessage } from "@anton/domain";
import type { ToolCall, Usage } from "@anton/domain";
import {
  CancelledError,
  MalformedResponseError,
  TimeoutError,
  assertRequestSupported,
} from "../contracts/index.js";
import type {
  GenerateOptions,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  RequestMode,
} from "../contracts/index.js";

/** Waits for `ms`, or until a stream is cancelled. */
export interface DelayStep {
  readonly type: "delay";
  readonly ms: number;
}

/** Never finishes on its own. Only cancellation or the request timeout ends it. */
export interface StallStep {
  readonly type: "stall";
}

/** One scripted action: a stream event to emit, or a pause. */
export type FakeStep = ModelStreamEvent | DelayStep | StallStep;

/** The scripted answer to one request. */
export type FakeScript = readonly FakeStep[];

export interface FakeProviderOptions {
  readonly id?: string;
  /** Overrides on top of `DEFAULT_FAKE_CAPABILITIES`. */
  readonly capabilities?: Partial<ModelCapabilities>;
  /** Simulates an adapter's request timeout: a pause that would outlast it ends in a TimeoutError. */
  readonly requestTimeoutMs?: number;
}

export const DEFAULT_FAKE_CAPABILITIES: ModelCapabilities = {
  streaming: true,
  toolCalling: true,
  parallelToolCalls: true,
  structuredOutput: true,
  imageInput: true,
  audioInput: false,
  audioOutput: false,
  cancellation: true,
  contextLength: null,
};

const DEFAULT_FAKE_ID = "fake";
const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

type WaitOutcome = "elapsed" | "cancelled" | "timed-out";

/**
 * An in-memory `ModelProvider` driven by scripts, one per request, consumed in order.
 *
 * It behaves like a well-written adapter: it refuses unsupported features first, ends a failed
 * stream with a terminal `error` event, and turns a script that stops early into a
 * `MalformedResponseError`. `generate` is built from the same playback as `stream`, so the two
 * cannot disagree.
 */
export class FakeProvider implements ModelProvider {
  readonly id: string;
  readonly #capabilities: ModelCapabilities;
  readonly #requestTimeoutMs: number;
  readonly #scripts: FakeScript[] = [];
  readonly #requests: ModelRequest[] = [];

  constructor(options: FakeProviderOptions = {}) {
    this.id = options.id ?? DEFAULT_FAKE_ID;
    this.#capabilities = { ...DEFAULT_FAKE_CAPABILITIES, ...options.capabilities };
    this.#requestTimeoutMs = options.requestTimeoutMs ?? Number.POSITIVE_INFINITY;
  }

  /** Queues the answer to the next request that has no answer yet. */
  enqueue(script: FakeScript): this {
    this.#scripts.push(script);
    return this;
  }

  /**
   * Every request accepted so far, in order. A request refused as unsupported is not listed,
   * because a real adapter refuses before anything is sent and the conformance suite relies on it.
   */
  get requests(): readonly ModelRequest[] {
    return this.#requests;
  }

  getCapabilities(): Promise<ModelCapabilities> {
    return Promise.resolve({ ...this.#capabilities });
  }

  async generate(request: ModelRequest, options: GenerateOptions = {}): Promise<ModelResponse> {
    const events = this.#begin(request, "generate", options);
    const toolCalls: ToolCall[] = [];
    let text = "";
    let usage = NO_USAGE;

    for await (const event of events) {
      switch (event.type) {
        case "text-delta":
          text += event.text;
          break;
        case "tool-call-complete":
          toolCalls.push(event.toolCall);
          break;
        case "usage":
          usage = event.usage;
          break;
        case "error":
          throw event.error;
        case "done":
          return {
            message: assistantMessage(text, toolCalls),
            finishReason: event.finishReason,
            usage,
          };
        case "tool-call-delta":
          break;
      }
    }
    // `#play` always ends with `done` or `error`, so reaching this line is a bug in the fake.
    throw new MalformedResponseError("Scripted playback ended without a terminal event");
  }

  async *stream(
    request: ModelRequest,
    options: GenerateOptions = {},
  ): AsyncGenerator<ModelStreamEvent> {
    yield* this.#begin(request, "stream", options);
  }

  #begin(
    request: ModelRequest,
    mode: RequestMode,
    options: GenerateOptions,
  ): AsyncGenerator<ModelStreamEvent> {
    assertRequestSupported(this.id, this.#capabilities, request, mode);
    this.#requests.push(request);
    const script = this.#scripts.shift();
    if (script === undefined) {
      throw new Error(`FakeProvider "${this.id}" has no scripted answer left for this request`);
    }
    return this.#play(script, options.signal);
  }

  async *#play(
    script: FakeScript,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<ModelStreamEvent> {
    const deadline = Date.now() + this.#requestTimeoutMs;

    for (const step of script) {
      if (signal?.aborted === true) {
        yield cancelledEvent();
        return;
      }
      if (step.type === "delay" || step.type === "stall") {
        const outcome = await wait(step.type === "delay" ? step.ms : Infinity, deadline, signal);
        if (outcome === "cancelled") {
          yield cancelledEvent();
          return;
        }
        if (outcome === "timed-out") {
          yield { type: "error", error: new TimeoutError("The request timed out") };
          return;
        }
        continue;
      }
      yield step;
      if (step.type === "done" || step.type === "error") {
        return;
      }
    }
    yield {
      type: "error",
      error: new MalformedResponseError("The response ended without a terminal event"),
    };
  }
}

function cancelledEvent(): ModelStreamEvent {
  return { type: "error", error: new CancelledError("The request was cancelled") };
}

function wait(ms: number, deadline: number, signal: AbortSignal | undefined): Promise<WaitOutcome> {
  const budgetMs = Math.max(deadline - Date.now(), 0);
  const outlastsDeadline = ms > budgetMs;
  const sleepMs = outlastsDeadline ? budgetMs : ms;

  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve("cancelled");
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const settle = (outcome: WaitOutcome) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => {
      settle("cancelled");
    };
    if (Number.isFinite(sleepMs)) {
      timer = setTimeout(() => {
        settle(outlastsDeadline ? "timed-out" : "elapsed");
      }, sleepMs);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
