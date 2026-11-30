import type { ToolCall, Usage } from "@anton/domain";
import type { ModelProvider } from "../contracts/index.js";

/**
 * A string a provider must never repeat in an error. Scenarios plant it in the simulated upstream
 * error body, the way a real gateway can echo a key or prompt text back.
 */
export const LEAK_CANARY = "sk-canary-0000-do-not-repeat";

/** What the simulated upstream answers for one request. Adapters translate it to their wire format. */
export type ScenarioReply =
  | { readonly kind: "text"; readonly text: string; readonly usage: Usage }
  | {
      readonly kind: "tool-calls";
      readonly toolCalls: readonly ToolCall[];
      readonly usage: Usage;
    }
  | { readonly kind: "auth-failure"; readonly upstreamBody: string }
  | {
      readonly kind: "rate-limit";
      readonly retryAfterMs: number;
      readonly upstreamBody: string;
    }
  /** The upstream accepts the request and never answers. */
  | { readonly kind: "stall" }
  /** The upstream starts a text answer and then stops, or sends something unparseable. */
  | { readonly kind: "malformed" };

/** The upstream behavior one conformance case needs. */
export interface ConformanceScenario {
  /** One reply per request the case sends, in order. */
  readonly replies: readonly ScenarioReply[];
  /** The provider must give up on a stalled request after this long. Only the timeout case sets it. */
  readonly requestTimeoutMs?: number;
}

/** A provider built for one scenario, plus the cleanup its test double needs (a mock server, say). */
export interface ProviderUnderTest {
  readonly provider: ModelProvider;
  readonly dispose?: () => void | Promise<void>;
}

/**
 * Builds the provider a case runs against. A real adapter starts an HTTP mock server that serves
 * the scenario's replies and points the adapter at it.
 */
export type ProviderFactory = (
  scenario: ConformanceScenario,
) => ProviderUnderTest | Promise<ProviderUnderTest>;
