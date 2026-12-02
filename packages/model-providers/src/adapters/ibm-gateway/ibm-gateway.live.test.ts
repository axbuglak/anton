import { afterAll, beforeAll, describe, it } from "vitest";
import {
  liveNestedStructuredOutput,
  liveSystemRoleAndTokenLimit,
  liveToolHistoryWithoutTools,
} from "../../testing/live-only-checks.js";
import { runLiveCheck, runLiveConformanceSuite } from "../../testing/run-conformance-suite.js";
import type { LiveVerify } from "../../testing/scenarios.js";
import { formatBudgetSummary } from "./testing/budgeted-provider.js";
import { createLiveGateway, readLiveGatewayConfig } from "./testing/live-gateway.js";

/**
 * Real requests to the IBM gateway, billed to the key in the environment. Run it with
 * `pnpm test:live` and `ANTON_LIVE_TESTS=1` (docs/live-checks.md). It is excluded from the default
 * run, and it also skips itself unless the flag is exactly "1".
 *
 * With the flag set, a missing variable fails the run with the variable names. A requested live
 * run must never skip silently.
 */
const LIVE_REQUESTED = process.env["ANTON_LIVE_TESTS"] === "1";

describe.skipIf(!LIVE_REQUESTED)("IbmGatewayProvider against the real gateway", () => {
  const gateway = createLiveGateway(process.env);

  beforeAll(() => {
    // Fails once, with the variable names, instead of once per test.
    readLiveGatewayConfig(process.env);
  });

  afterAll(() => {
    const summary = gateway.summary();
    if (summary !== undefined) {
      console.info(formatBudgetSummary(summary));
    }
  });

  runLiveConformanceSuite("IbmGatewayProvider", gateway.environment);

  describe("open live checks of ADR-0010", () => {
    function liveOnly(name: string, check: LiveVerify): void {
      it(name, async (context) => {
        await runLiveCheck(check, gateway.environment, async (message, type) => {
          await context.annotate(message, type);
        });
      });
    }

    liveOnly("structured output on a nested strict schema", liveNestedStructuredOutput);
    liveOnly("tool history with no declared tools", liveToolHistoryWithoutTools);
    liveOnly("system role message with a token limit", liveSystemRoleAndTokenLimit);
  });
});
