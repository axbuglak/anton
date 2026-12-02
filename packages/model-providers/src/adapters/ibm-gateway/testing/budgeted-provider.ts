import type { Usage } from "@anton/domain";
import type {
  GenerateOptions,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../../contracts/index.js";

/** A live run is a handful of short answers. These caps keep a bug from running up a bill. */
export const MAX_LIVE_OUTPUT_TOKENS = 200;
export const MAX_LIVE_REQUESTS = 20;

/** The run asked for more requests than its budget allows. Nothing was sent. */
export class LiveBudgetExceededError extends Error {
  constructor(readonly maxRequests: number) {
    super(`Live request budget exhausted: at most ${String(maxRequests)} requests per run`);
    this.name = "LiveBudgetExceededError";
  }
}

/** Counts only. It never holds a prompt, an answer, an ID or a key, so it is safe to print. */
export interface BudgetSummary {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Sum of the costs the gateway reported. */
  readonly costUsd: number;
  /** How many answers carried a cost, since the gateway reports it only sometimes. */
  readonly costReports: number;
}

interface BudgetState {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costReports: number;
}

/**
 * Decorator that keeps a live run small and countable: it clamps `maxOutputTokens`, refuses a
 * request over the limit before sending it, and sums the usage the provider reports. Providers made
 * with `withProvider` share the same budget, so a second provider (a fake key) counts too.
 */
export class BudgetedProvider implements ModelProvider {
  readonly id: string;
  readonly #inner: ModelProvider;
  readonly #state: BudgetState;

  constructor(
    inner: ModelProvider,
    state: BudgetState = {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costReports: 0,
    },
  ) {
    this.id = inner.id;
    this.#inner = inner;
    this.#state = state;
  }

  /** Another provider that spends from the same budget. */
  withProvider(inner: ModelProvider): BudgetedProvider {
    return new BudgetedProvider(inner, this.#state);
  }

  summary(): BudgetSummary {
    return { ...this.#state };
  }

  getCapabilities(): Promise<ModelCapabilities> {
    return this.#inner.getCapabilities();
  }

  async generate(request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse> {
    this.#claimRequest();
    const response = await this.#inner.generate(clamp(request), options);
    this.#record(response.usage);
    return response;
  }

  async *stream(
    request: ModelRequest,
    options?: GenerateOptions,
  ): AsyncGenerator<ModelStreamEvent> {
    this.#claimRequest();
    for await (const event of this.#inner.stream(clamp(request), options)) {
      if (event.type === "usage") {
        this.#record(event.usage);
      }
      yield event;
    }
  }

  #claimRequest(): void {
    if (this.#state.requests >= MAX_LIVE_REQUESTS) {
      throw new LiveBudgetExceededError(MAX_LIVE_REQUESTS);
    }
    this.#state.requests += 1;
  }

  #record(usage: Usage): void {
    this.#state.inputTokens += usage.inputTokens;
    this.#state.outputTokens += usage.outputTokens;
    if (usage.costUsd !== undefined) {
      this.#state.costUsd += usage.costUsd;
      this.#state.costReports += 1;
    }
  }
}

function clamp(request: ModelRequest): ModelRequest {
  const requested = request.limits?.maxOutputTokens ?? MAX_LIVE_OUTPUT_TOKENS;
  return {
    ...request,
    limits: { ...request.limits, maxOutputTokens: Math.min(requested, MAX_LIVE_OUTPUT_TOKENS) },
  };
}

/** The one block a live run prints at the end. */
export function formatBudgetSummary(summary: BudgetSummary): string {
  return [
    "live run summary",
    `  requests: ${String(summary.requests)} of ${String(MAX_LIVE_REQUESTS)}`,
    `  input tokens: ${String(summary.inputTokens)}`,
    `  output tokens: ${String(summary.outputTokens)}`,
    `  cost reported: ${String(summary.costReports)} answers, ${summary.costUsd.toFixed(6)} USD`,
  ].join("\n");
}
