import { describe, it } from "vitest";
import type { ModelCapabilities } from "../contracts/index.js";
import { CONFORMANCE_CASES } from "./conformance-cases.js";
import type { ConformanceCase } from "./conformance-cases.js";
import type { ProviderFactory } from "./scenarios.js";

/** Why a case does not apply to a provider, or `undefined` when it must run. */
export function skipReason(
  conformanceCase: ConformanceCase,
  capabilities: ModelCapabilities,
): string | undefined {
  const { requires } = conformanceCase;
  if (requires === undefined || capabilities[requires]) {
    return undefined;
  }
  return `provider does not declare the ${requires} capability`;
}

export type CaseOutcome =
  { readonly status: "passed" } | { readonly status: "skipped"; readonly reason: string };

/**
 * Builds a provider for the case's scenario and runs it. A failed expectation rejects. The
 * provider is always disposed, so a mock server never outlives its case.
 */
export async function runConformanceCase(
  factory: ProviderFactory,
  conformanceCase: ConformanceCase,
): Promise<CaseOutcome> {
  const { provider, dispose } = await factory(conformanceCase.scenario);
  try {
    const capabilities = await provider.getCapabilities();
    const reason = skipReason(conformanceCase, capabilities);
    if (reason !== undefined) {
      return { status: "skipped", reason };
    }
    await conformanceCase.verify(provider, capabilities);
    return { status: "passed" };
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
        }
      });
    }
  });
}
