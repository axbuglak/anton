import { describe, expect, it } from "vitest";
import type { ModelCapabilities } from "../contracts/index.js";
import { CONFORMANCE_CASES, LIVE_EXCLUDED_CASES } from "./conformance-cases.js";
import type { ConformanceCase, SentRequests } from "./conformance-cases.js";
import type {
  LiveContext,
  LiveProviderEnvironment,
  LiveVerify,
  ProviderFactory,
  ProviderUnderTest,
  RequestFacts,
} from "./scenarios.js";

/** Why a case does not apply to a provider, or `undefined` when it must run. */
export function skipReason(
  conformanceCase: ConformanceCase,
  capabilities: ModelCapabilities,
): string | undefined {
  const { requires, skipWhen } = conformanceCase;
  if (requires !== undefined && !capabilities[requires]) {
    return `provider does not declare the ${requires} capability`;
  }
  return skipWhen?.(capabilities);
}

export type CaseOutcome =
  /** `skippedHalves` lists the parts of the case that did not apply, each with its reason. */
  | { readonly status: "passed"; readonly skippedHalves: readonly string[] }
  | { readonly status: "skipped"; readonly reason: string };

function requireSentRequests(under: ProviderUnderTest, caseName: string): SentRequests {
  const { sentRequests } = under;
  if (sentRequests === undefined) {
    // A provider that cannot show what it sent would pass the request checks without being checked.
    return () => {
      throw new Error(`Case "${caseName}" inspects sent requests, but the provider reports none`);
    };
  }
  return sentRequests;
}

function expectScenarioRequests(
  conformanceCase: ConformanceCase,
  sentRequests: () => RequestFacts[],
): void {
  const { expectRequest } = conformanceCase.scenario;
  if (expectRequest === undefined) {
    return;
  }
  const requests = sentRequests();
  expect(requests.length, "the provider must send at least one request").toBeGreaterThan(0);
  requests.forEach((facts, index) => {
    expectRequest(facts, index);
  });
}

/**
 * Builds a provider for the case's scenario and runs it. A failed expectation rejects. The
 * provider is always disposed, so a mock server never outlives its case.
 */
export async function runConformanceCase(
  factory: ProviderFactory,
  conformanceCase: ConformanceCase,
): Promise<CaseOutcome> {
  const under = await factory(conformanceCase.scenario);
  const { provider, dispose } = under;
  try {
    const capabilities = await provider.getCapabilities();
    const reason = skipReason(conformanceCase, capabilities);
    if (reason !== undefined) {
      return { status: "skipped", reason };
    }
    const sentRequests = requireSentRequests(under, conformanceCase.name);
    const skippedHalves: string[] = [];
    await conformanceCase.verify(
      provider,
      capabilities,
      sentRequests,
      (halfReason) => {
        skippedHalves.push(halfReason);
      },
      { streamUsage: under.streamUsage ?? "required" },
    );
    expectScenarioRequests(conformanceCase, sentRequests);
    return { status: "passed", skippedHalves };
  } finally {
    await dispose?.();
  }
}

/**
 * Registers the shared provider conformance suite (spec §5.8) under `describe(name)`.
 *
 * Every adapter calls this from its own test file with a factory that returns the adapter wired to
 * a mock upstream for the given scenario. A case the provider does not support is reported as
 * skipped together with the reason, never passed silently.
 */
export function runProviderConformanceSuite(name: string, factory: ProviderFactory): void {
  describe(`provider conformance: ${name}`, () => {
    for (const conformanceCase of CONFORMANCE_CASES) {
      it(conformanceCase.name, async (context) => {
        const outcome = await runConformanceCase(factory, conformanceCase);
        if (outcome.status === "skipped") {
          context.skip(outcome.reason);
          return;
        }
        // A passed case that skipped a half must say so in the report, not look fully covered.
        for (const halfReason of outcome.skippedHalves) {
          await context.annotate(halfReason, "warning");
        }
      });
    }
  });
}

/** Gives a live check what it needs besides the provider: capabilities, a report channel and keys. */
export async function runLiveCheck(
  check: LiveVerify,
  environment: LiveProviderEnvironment,
  annotate: LiveContext["annotate"],
): Promise<void> {
  const capabilities = await environment.provider.getCapabilities();
  await check(environment.provider, {
    capabilities,
    annotate,
    withApiKey: (apiKey) => environment.withApiKey(apiKey),
  });
}

/**
 * Runs the live check of a case against the real upstream, or reports why it does not apply. The
 * environment decides which provider and which key the check uses, so the case stays free of
 * configuration.
 */
export async function runLiveConformanceCase(
  conformanceCase: ConformanceCase,
  environment: LiveProviderEnvironment,
  annotate: LiveContext["annotate"],
): Promise<CaseOutcome> {
  const { liveVerify } = conformanceCase;
  if (liveVerify === undefined) {
    return {
      status: "skipped",
      reason: LIVE_EXCLUDED_CASES.get(conformanceCase.name) ?? "no live check",
    };
  }
  const reason = skipReason(conformanceCase, await environment.provider.getCapabilities());
  if (reason !== undefined) {
    return { status: "skipped", reason };
  }
  await runLiveCheck(liveVerify, environment, annotate);
  return { status: "passed", skippedHalves: [] };
}

/**
 * Registers the live half of the shared suite under `describe(name)`: every case with a
 * `liveVerify` runs against the real upstream, and every excluded case is listed as skipped with
 * its reason. Property assertions only, since a real answer cannot be scripted.
 */
export function runLiveConformanceSuite(name: string, environment: LiveProviderEnvironment): void {
  describe(`live provider conformance: ${name}`, () => {
    for (const conformanceCase of CONFORMANCE_CASES) {
      if (conformanceCase.liveVerify === undefined) {
        const reason = LIVE_EXCLUDED_CASES.get(conformanceCase.name) ?? "no live check";
        it.skip(`${conformanceCase.name} (excluded: ${reason})`, () => undefined);
        continue;
      }
      it(conformanceCase.name, async (context) => {
        const outcome = await runLiveConformanceCase(
          conformanceCase,
          environment,
          async (message, type) => {
            await context.annotate(message, type);
          },
        );
        if (outcome.status === "skipped") {
          context.skip(outcome.reason);
        }
      });
    }
  });
}
