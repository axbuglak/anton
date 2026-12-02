import type { ToolCall, Usage } from "@anton/domain";
import type { ModelCapabilities, ModelProvider } from "../contracts/index.js";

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

/**
 * What one request carried to the upstream, reduced to the facts a case can check without knowing
 * the wire format. An adapter derives it from the HTTP body its mock server received.
 */
export interface RequestFacts {
  /** The text parts of user messages, in order. */
  readonly userTexts: readonly string[];
  readonly toolNames: readonly string[];
  /** The `toolCallId` of every tool result message. */
  readonly toolResultIds: readonly string[];
  readonly hasResponseSchema: boolean;
  readonly imageCount: number;
}

/** The upstream behavior one conformance case needs. */
export interface ConformanceScenario {
  /** One reply per request the case sends, in order. */
  readonly replies: readonly ScenarioReply[];
  /** The provider must give up on a stalled request after this long. Only the timeout case sets it. */
  readonly requestTimeoutMs?: number;
  /**
   * Checks one request the provider sent, by position. Runs after the case's own verification, and
   * fails when the provider cannot report its sent requests.
   */
  readonly expectRequest?: (facts: RequestFacts, index: number) => void;
}

/**
 * Whether a provider's streams must carry a usage event. "required" (the default) fails a stream
 * that omits it, so usage cannot be dropped silently. "optional" is an explicit opt-in for an
 * upstream that does not send stream usage at all. What a stream does report is checked either way.
 */
export type StreamUsagePolicy = "required" | "optional";

/** A provider built for one scenario, plus the cleanup its test double needs (a mock server, say). */
export interface ProviderUnderTest {
  readonly provider: ModelProvider;
  readonly dispose?: () => void | Promise<void>;
  /**
   * Every request that reached the upstream so far, in order. A request the provider refused
   * before sending is not in the list. Optional, because a provider may not be able to observe it.
   */
  readonly sentRequests?: () => RequestFacts[];
  /** Defaults to "required". */
  readonly streamUsage?: StreamUsagePolicy;
}

/**
 * Builds the provider a case runs against. A real adapter starts an HTTP mock server that serves
 * the scenario's replies and points the adapter at it.
 */
export type ProviderFactory = (
  scenario: ConformanceScenario,
) => ProviderUnderTest | Promise<ProviderUnderTest>;

/** What a live check can do besides calling the provider it is given. */
export interface LiveContext {
  /** What the provider declares, so a live check can skip a half that does not apply. */
  readonly capabilities: ModelCapabilities;
  /** Puts a note in the test report. A soft expectation that was not met is a "warning". */
  readonly annotate: (message: string, type?: "notice" | "warning") => Promise<void>;
  /** A provider for the same upstream that sends this key instead of the configured one. */
  readonly withApiKey: (apiKey: string) => ModelProvider;
}

/**
 * One conformance case against a real upstream. Property assertions only, because the exact text,
 * tool calls and usage of a real answer cannot be known in advance.
 */
export type LiveVerify = (provider: ModelProvider, context: LiveContext) => Promise<void>;

/** The real upstream a live run talks to. Both providers share one budget of requests and tokens. */
export interface LiveProviderEnvironment {
  readonly provider: ModelProvider;
  /** A provider for the same upstream that sends `apiKey`. Used to provoke an authentication failure. */
  withApiKey(apiKey: string): ModelProvider;
}
