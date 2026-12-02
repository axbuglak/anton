import { describe, expect, it } from "vitest";
import { CONFORMANCE_CASES } from "../../testing/conformance-cases.js";
import {
  runConformanceCase,
  runProviderConformanceSuite,
} from "../../testing/run-conformance-suite.js";
import type { ProviderFactory } from "../../testing/scenarios.js";
import { DEFAULT_TIMEOUT_MS } from "./config.js";
import { startGatewayUnderTest } from "./testing/gateway-under-test.js";
import { wireReplyFor } from "./testing/scenario-replies.js";
import { factsOfWireBody } from "./testing/wire-facts.js";

/**
 * One mock gateway per scenario. Retry is off because conformance replies are sized for a single
 * attempt: a retry would consume the next scripted reply. Retry has its own tests in
 * `ibm-gateway.http.test.ts`.
 */
const ibmGatewayFactory: ProviderFactory = async (scenario) => {
  const { provider, gateway } = await startGatewayUnderTest({
    replies: scenario.replies.map(wireReplyFor),
    config: {
      timeoutMs: scenario.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryAfterMs: 0 },
    },
  });
  return {
    provider,
    dispose: () => gateway.dispose(),
    // ADR-0007: the observed gateway streams carry no usage chunk, and the request does not ask for
    // one (no `stream_options`), so this adapter has none to report.
    streamUsage: "optional",
    sentRequests: () => gateway.requests.map((request) => factsOfWireBody(request.body)),
  };
};

// Cases the adapter cannot serve yet are reported as skipped with the capability reason in the
// test report: tools, structured output and images until P1-06.
runProviderConformanceSuite("IbmGatewayProvider (text, errors and streaming)", ibmGatewayFactory);

/** The cases skipped today, so enabling a capability later forces this list to be revisited. */
const EXPECTED_SKIPPED_CASES = [
  "tool call and tool result continuation",
  "multiple tool calls in one answer",
  "structured output",
  "image input",
];

describe("IbmGatewayProvider conformance coverage", () => {
  it("skips only the cases that need tools, structured output or images", async () => {
    const skipped: string[] = [];
    for (const conformanceCase of CONFORMANCE_CASES) {
      const outcome = await runConformanceCase(ibmGatewayFactory, conformanceCase);
      if (outcome.status === "skipped") {
        skipped.push(conformanceCase.name);
        expect(outcome.reason).toMatch(/does not declare/);
      }
    }

    expect(skipped).toEqual(EXPECTED_SKIPPED_CASES);
  });
});
