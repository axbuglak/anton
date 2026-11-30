import { describe, expect, it } from "vitest";
import type {
  GenerateOptions,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../contracts/index.js";
import { CONFORMANCE_CASES } from "./conformance-cases.js";
import { createFakeProviderForScenario, fakeProviderFactory } from "./fake-provider-factory.js";
import {
  runConformanceCase,
  runProviderConformanceSuite,
  skipReason,
} from "./run-conformance-suite.js";
import type { ConformanceScenario, ProviderFactory } from "./scenarios.js";
import { LEAK_CANARY } from "./scenarios.js";

// The suite against the fake provider with every capability on. Anything skipped here is a bug.
runProviderConformanceSuite("FakeProvider (full capabilities)", fakeProviderFactory());

// Capability-aware skipping, with the reason printed in the test report.
runProviderConformanceSuite(
  "FakeProvider (text only)",
  fakeProviderFactory({
    capabilities: {
      streaming: false,
      toolCalling: false,
      parallelToolCalls: false,
      structuredOutput: false,
      imageInput: false,
      cancellation: false,
    },
  }),
);

/** Wraps the fake and lets a test break one behavior. Each subclass below breaks exactly one. */
abstract class BrokenProvider implements ModelProvider {
  readonly id = "broken";
  protected readonly inner: ModelProvider;

  constructor(scenario: ConformanceScenario) {
    this.inner = createFakeProviderForScenario(scenario);
  }

  getCapabilities() {
    return this.inner.getCapabilities();
  }

  generate(request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse> {
    return this.inner.generate(request, options);
  }

  stream(request: ModelRequest, options?: GenerateOptions): AsyncIterable<ModelStreamEvent> {
    return this.inner.stream(request, options);
  }
}

/** Swallows every failure: generate returns an empty answer, a stream ends as if it finished. */
class ErrorSwallowingProvider extends BrokenProvider {
  override async generate(request: ModelRequest, options?: GenerateOptions) {
    try {
      return await super.generate(request, options);
    } catch {
      return {
        message: { role: "assistant" as const, content: [], toolCalls: [] },
        finishReason: "stop" as const,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    }
  }

  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    for await (const event of super.stream(request, options)) {
      yield event.type === "error" ? ({ type: "done", finishReason: "stop" } as const) : event;
    }
  }
}

/** Ends a failed stream without any terminal event. */
class SilentStreamProvider extends BrokenProvider {
  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    for await (const event of super.stream(request, options)) {
      if (event.type === "error") {
        return;
      }
      yield event;
    }
  }
}

/** Copies the upstream error body into the thrown message. */
class LeakingProvider extends BrokenProvider {
  override async generate(request: ModelRequest, options?: GenerateOptions) {
    try {
      return await super.generate(request, options);
    } catch (error) {
      throw Object.assign(error as Error, { message: `upstream said: ${LEAK_CANARY}` });
    }
  }
}

/** Handles errors correctly in generate but repeats the upstream body in a stream error. */
class StreamLeakingProvider extends BrokenProvider {
  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    for await (const event of super.stream(request, options)) {
      yield event.type === "error"
        ? { type: "error" as const, error: Object.assign(event.error, { message: LEAK_CANARY }) }
        : event;
    }
  }
}

/** Keeps the upstream body out of the message but attaches it as the error cause. */
class CauseLeakingProvider extends BrokenProvider {
  override async generate(request: ModelRequest, options?: GenerateOptions) {
    try {
      return await super.generate(request, options);
    } catch (error) {
      throw Object.assign(error as Error, { cause: LEAK_CANARY });
    }
  }
}

/** Reports usage as zero no matter what the upstream said. */
class UsageDroppingProvider extends BrokenProvider {
  override async generate(request: ModelRequest, options?: GenerateOptions) {
    const response = await super.generate(request, options);
    return { ...response, usage: { inputTokens: 0, outputTokens: 0 } };
  }
}

/** Ignores the abort signal, so cancellation only ends when the request does. */
class SignalIgnoringProvider extends BrokenProvider {
  override generate(request: ModelRequest) {
    return super.generate(request);
  }

  override stream(request: ModelRequest) {
    return super.stream(request);
  }
}

/** Keeps only the first tool call of an answer. */
class ToolCallDroppingProvider extends BrokenProvider {
  override async generate(request: ModelRequest, options?: GenerateOptions) {
    const response = await super.generate(request, options);
    return {
      ...response,
      message: { ...response.message, toolCalls: response.message.toolCalls.slice(0, 1) },
    };
  }
}

function brokenFactory(create: (scenario: ConformanceScenario) => ModelProvider): ProviderFactory {
  return (scenario) => ({ provider: create(scenario) });
}

function caseNamed(name: string) {
  const found = CONFORMANCE_CASES.find((candidate) => candidate.name.includes(name));
  if (found === undefined) {
    throw new Error(`No conformance case matches "${name}"`);
  }
  return found;
}

describe("the suite rejects a broken provider", () => {
  const expectations: ReadonlyArray<{
    readonly flaw: string;
    readonly create: (scenario: ConformanceScenario) => ModelProvider;
    readonly failingCases: readonly string[];
    /** The failure message must match, so a case cannot pass by failing for an unrelated reason. */
    readonly reason: RegExp;
  }> = [
    {
      flaw: "swallows errors",
      create: (scenario) => new ErrorSwallowingProvider(scenario),
      failingCases: ["timeout", "rate-limit", "authentication", "cancellation", "malformed"],
      reason: /expected .* to be an instance of|ended with|must end with an error event/,
    },
    {
      flaw: "ends a failed stream without a terminal event",
      create: (scenario) => new SilentStreamProvider(scenario),
      failingCases: ["cancellation", "malformed"],
      reason: /exactly one done or error event/,
    },
    {
      flaw: "repeats the upstream error body",
      create: (scenario) => new LeakingProvider(scenario),
      failingCases: ["rate-limit", "authentication"],
      reason: /must not repeat the upstream body/,
    },
    {
      flaw: "repeats the upstream body only in a stream error",
      create: (scenario) => new StreamLeakingProvider(scenario),
      failingCases: ["rate-limit", "authentication"],
      reason: /must not repeat the upstream body/,
    },
    {
      flaw: "repeats the upstream body in the error cause",
      create: (scenario) => new CauseLeakingProvider(scenario),
      failingCases: ["rate-limit", "authentication"],
      reason: /causes must not repeat the upstream body/,
    },
    {
      flaw: "drops usage",
      create: (scenario) => new UsageDroppingProvider(scenario),
      failingCases: ["usage"],
      reason: /inputTokens/,
    },
    {
      flaw: "ignores the abort signal",
      create: (scenario) => new SignalIgnoringProvider(scenario),
      failingCases: ["cancellation"],
      reason: /did not stop after cancellation/,
    },
    {
      flaw: "drops a parallel tool call",
      create: (scenario) => new ToolCallDroppingProvider(scenario),
      failingCases: ["multiple tool calls"],
      reason: /deeply equal/,
    },
  ];

  for (const { flaw, create, failingCases, reason } of expectations) {
    describe(`a provider that ${flaw}`, () => {
      for (const caseName of failingCases) {
        it(`fails "${caseName}"`, async () => {
          await expect(
            runConformanceCase(brokenFactory(create), caseNamed(caseName)),
          ).rejects.toThrow(reason);
        });
      }
    });
  }

  it("passes the same cases for the unbroken fake, so the failures above are the flaws", async () => {
    for (const conformanceCase of CONFORMANCE_CASES) {
      await expect(runConformanceCase(fakeProviderFactory(), conformanceCase)).resolves.toEqual({
        status: "passed",
      });
    }
  });
});

describe("capability-aware skipping", () => {
  it("covers all twelve cases of spec 5.8 with distinct names", () => {
    expect(CONFORMANCE_CASES).toHaveLength(12);
    expect(new Set(CONFORMANCE_CASES.map((conformanceCase) => conformanceCase.name)).size).toBe(12);
  });

  it("skips exactly the cases whose capability is missing, with a reason", async () => {
    const factory = fakeProviderFactory({
      capabilities: { imageInput: false, parallelToolCalls: false },
    });

    const outcomes = await Promise.all(
      CONFORMANCE_CASES.map(async (conformanceCase) => ({
        name: conformanceCase.name,
        outcome: await runConformanceCase(factory, conformanceCase),
      })),
    );

    const skipped = outcomes.filter(({ outcome }) => outcome.status === "skipped");
    expect(skipped.map(({ name }) => name)).toEqual([
      "multiple tool calls in one answer",
      "image input",
    ]);
    for (const { outcome } of skipped) {
      expect(outcome).toMatchObject({
        reason: expect.stringMatching(/does not declare/) as string,
      });
    }
  });

  it("does not skip a case that has no capability requirement", async () => {
    const noCapabilities = await createFakeProviderForScenario(caseNamed("basic text").scenario, {
      capabilities: { streaming: false, toolCalling: false },
    }).getCapabilities();

    expect(skipReason(caseNamed("basic text"), noCapabilities)).toBeUndefined();
    expect(skipReason(caseNamed("streaming text"), noCapabilities)).toMatch(/streaming/);
  });

  it("disposes the provider even when a case fails", async () => {
    let disposed = false;
    const factory: ProviderFactory = (scenario) => ({
      provider: new ErrorSwallowingProvider(scenario),
      dispose: () => {
        disposed = true;
      },
    });

    await expect(runConformanceCase(factory, caseNamed("authentication"))).rejects.toThrow();
    expect(disposed).toBe(true);
  });
});
