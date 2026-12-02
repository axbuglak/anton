import { describe, expect, it } from "vitest";
import type { Usage } from "@anton/domain";
import { TimeoutError, UnsupportedCapabilityError } from "../contracts/index.js";
import type {
  BooleanCapability,
  GenerateOptions,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../contracts/index.js";
import { CONFORMANCE_CASES } from "./conformance-cases.js";
import type { FakeProvider } from "../fake/fake-provider.js";
import {
  createFakeProviderForScenario,
  factsOfRequest,
  fakeProviderFactory,
} from "./fake-provider-factory.js";
import {
  runConformanceCase,
  runProviderConformanceSuite,
  skipReason,
} from "./run-conformance-suite.js";
import type {
  ConformanceScenario,
  ProviderFactory,
  RequestFacts,
  StreamUsagePolicy,
} from "./scenarios.js";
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
  protected readonly inner: FakeProvider;

  constructor(scenario: ConformanceScenario) {
    this.inner = createFakeProviderForScenario(scenario);
  }

  /** What reached the wrapped fake, which stands in for the upstream. */
  sentRequests(): RequestFacts[] {
    return this.inner.requests.map(factsOfRequest);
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

/** Rewrites every usage event of a stream and leaves `generate` untouched. */
class StreamUsageRewritingProvider extends BrokenProvider {
  constructor(
    scenario: ConformanceScenario,
    private readonly rewrite: (usage: Usage) => Usage[],
  ) {
    super(scenario);
  }

  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    for await (const event of super.stream(request, options)) {
      if (event.type !== "usage") {
        yield event;
        continue;
      }
      for (const usage of this.rewrite(event.usage)) {
        yield { type: "usage" as const, usage };
      }
    }
  }
}

const wrongInputTokens = (usage: Usage): Usage[] => [{ ...usage, inputTokens: 0 }];
const withCost = (usage: Usage): Usage[] => [{ ...usage, costUsd: 0.01 }];
const twice = (usage: Usage): Usage[] => [usage, usage];
const noUsage = (): Usage[] => [];

/** Ends a stream with `done` where the upstream failed, but keeps `generate` correct. */
class StreamErrorAsDoneProvider extends BrokenProvider {
  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    for await (const event of super.stream(request, options)) {
      yield event.type === "error" ? ({ type: "done", finishReason: "stop" } as const) : event;
    }
  }
}

/** Never ends a stream once the upstream stalls, as if it had no request timeout on streams. */
class StreamIgnoringTimeoutProvider extends BrokenProvider {
  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    for await (const event of super.stream(request, options)) {
      if (event.type === "error" && event.error instanceof TimeoutError) {
        await new Promise<never>(() => undefined);
      }
      yield event;
    }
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

/** Rewrites the events of a stream, so a test can break the tool-call part of it. */
class StreamEventRewritingProvider extends BrokenProvider {
  constructor(
    scenario: ConformanceScenario,
    private readonly rewrite: (events: ModelStreamEvent[]) => ModelStreamEvent[],
  ) {
    super(scenario);
  }

  override async *stream(request: ModelRequest, options?: GenerateOptions) {
    const events: ModelStreamEvent[] = [];
    for await (const event of super.stream(request, options)) {
      events.push(event);
    }
    yield* this.rewrite(events);
  }
}

const dropFirstDelta = (events: ModelStreamEvent[]): ModelStreamEvent[] => {
  const index = events.findIndex((event) => event.type === "tool-call-delta");
  return events.filter((_event, position) => position !== index);
};
const completeEachCallTwice = (events: ModelStreamEvent[]): ModelStreamEvent[] =>
  events.flatMap((event): ModelStreamEvent[] =>
    event.type === "tool-call-complete" ? [event, event] : [event],
  );
const finishWithStop = (events: ModelStreamEvent[]): ModelStreamEvent[] =>
  events.map((event) =>
    event.type === "done" ? { type: "done", finishReason: "stop" as const } : event,
  );
const completeBeforeLastFragment = (events: ModelStreamEvent[]): ModelStreamEvent[] => {
  const isCompletion = (event: ModelStreamEvent) => event.type === "tool-call-complete";
  return [...events.filter(isCompletion), ...events.filter((event) => !isCompletion(event))];
};
const dropCompletions = (events: ModelStreamEvent[]): ModelStreamEvent[] =>
  events.filter((event) => event.type !== "tool-call-complete");
const twoTerminalEvents = (events: ModelStreamEvent[]): ModelStreamEvent[] => [
  ...events,
  { type: "done", finishReason: "tool_calls" },
];

/** Changes the request on its way to the upstream, the way a buggy request mapper would. */
class RequestRewritingProvider extends BrokenProvider {
  constructor(
    scenario: ConformanceScenario,
    private readonly rewrite: (request: ModelRequest) => ModelRequest,
  ) {
    super(scenario);
  }

  override generate(request: ModelRequest, options?: GenerateOptions) {
    return super.generate(this.rewrite(request), options);
  }
}

const dropToolResults = (request: ModelRequest): ModelRequest => ({
  ...request,
  messages: request.messages.filter((message) => message.role !== "tool"),
});
const dropUserText = (request: ModelRequest): ModelRequest => ({
  ...request,
  messages: request.messages.map((message) =>
    message.role === "user"
      ? { ...message, content: message.content.filter((part) => part.type !== "text") }
      : message,
  ),
});
const dropResponseSchema = (request: ModelRequest): ModelRequest => ({
  messages: request.messages,
});
const dropImages = (request: ModelRequest): ModelRequest => ({
  ...request,
  messages: request.messages.map((message) =>
    message.role === "user"
      ? { ...message, content: message.content.filter((part) => part.type !== "image") }
      : message,
  ),
});

/** Declares a capability as off but still sends the request that needs it. */
class SendingDespiteCapabilityProvider extends BrokenProvider {
  constructor(
    scenario: ConformanceScenario,
    protected readonly disabled: BooleanCapability,
  ) {
    super(scenario);
  }

  override async getCapabilities() {
    return { ...(await super.getCapabilities()), [this.disabled]: false };
  }
}

/** Refuses with the right error, but only after the request has already been sent. */
class RefusingAfterSendingProvider extends SendingDespiteCapabilityProvider {
  override async generate(request: ModelRequest, options?: GenerateOptions): Promise<never> {
    await super.generate(request, options);
    throw new UnsupportedCapabilityError(this.id, this.disabled);
  }
}

function brokenFactory(
  create: (scenario: ConformanceScenario) => BrokenProvider,
  streamUsage?: StreamUsagePolicy,
): ProviderFactory {
  return (scenario) => {
    const provider = create(scenario);
    return {
      provider,
      sentRequests: () => provider.sentRequests(),
      ...(streamUsage === undefined ? {} : { streamUsage }),
    };
  };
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
    readonly create: (scenario: ConformanceScenario) => BrokenProvider;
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
      flaw: "omits stream usage without opting in",
      create: (scenario) => new StreamUsageRewritingProvider(scenario, noUsage),
      failingCases: ["usage"],
      reason: /a stream must carry its usage unless the provider opts out/,
    },
    {
      flaw: "reports wrong usage on a stream",
      create: (scenario) => new StreamUsageRewritingProvider(scenario, wrongInputTokens),
      failingCases: ["usage"],
      reason: /stream usage must match the upstream/,
    },
    {
      flaw: "reports a cost on a stream",
      create: (scenario) => new StreamUsageRewritingProvider(scenario, withCost),
      failingCases: ["usage"],
      reason: /a stream never reports a cost/,
    },
    {
      flaw: "reports usage twice on a stream",
      create: (scenario) => new StreamUsageRewritingProvider(scenario, twice),
      failingCases: ["usage"],
      reason: /at most one usage event/,
    },
    {
      flaw: "ends a stalled stream with done instead of a timeout error",
      create: (scenario) => new StreamErrorAsDoneProvider(scenario),
      failingCases: ["timeout"],
      reason: /must end with an error event/,
    },
    {
      flaw: "never ends a stalled stream",
      create: (scenario) => new StreamIgnoringTimeoutProvider(scenario),
      failingCases: ["timeout"],
      reason: /a stalled stream did not end after the request timeout/,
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
    {
      flaw: "drops an argument fragment of a streamed tool call",
      create: (scenario) => new StreamEventRewritingProvider(scenario, dropFirstDelta),
      failingCases: ["streamed tool calls"],
      reason: /the fragments of call_search_1 must add up to its arguments|do not form JSON/,
    },
    {
      flaw: "completes a streamed tool call twice",
      create: (scenario) => new StreamEventRewritingProvider(scenario, completeEachCallTwice),
      failingCases: ["streamed tool calls"],
      reason: /must complete exactly once/,
    },
    {
      flaw: "never completes a streamed tool call",
      create: (scenario) => new StreamEventRewritingProvider(scenario, dropCompletions),
      failingCases: ["streamed tool calls"],
      reason: /must complete exactly once/,
    },
    {
      flaw: "completes a streamed tool call before its last fragment",
      create: (scenario) => new StreamEventRewritingProvider(scenario, completeBeforeLastFragment),
      failingCases: ["streamed tool calls"],
      reason: /must complete after its last fragment/,
    },
    {
      flaw: "ends a streamed tool call answer with the wrong finish reason",
      create: (scenario) => new StreamEventRewritingProvider(scenario, finishWithStop),
      failingCases: ["streamed tool calls"],
      reason: /finishReason/,
    },
    {
      flaw: "ends a streamed tool call answer with two terminal events",
      create: (scenario) => new StreamEventRewritingProvider(scenario, twoTerminalEvents),
      failingCases: ["streamed tool calls"],
      reason: /exactly one done or error event/,
    },
    {
      flaw: "drops the tool result from the request",
      create: (scenario) => new RequestRewritingProvider(scenario, dropToolResults),
      failingCases: ["tool call and tool result"],
      reason: /the tool result must be sent back/,
    },
    {
      flaw: "drops the user text from the request",
      create: (scenario) => new RequestRewritingProvider(scenario, dropUserText),
      failingCases: ["basic text"],
      reason: /the user's text must reach the upstream/,
    },
    {
      flaw: "drops the response schema from the request",
      create: (scenario) => new RequestRewritingProvider(scenario, dropResponseSchema),
      failingCases: ["structured output"],
      reason: /the response schema must reach the upstream/,
    },
    {
      flaw: "drops the image from the request",
      create: (scenario) => new RequestRewritingProvider(scenario, dropImages),
      failingCases: ["image input"],
      reason: /the image must reach the upstream/,
    },
    {
      flaw: "sends a request whose capability it declares as off",
      create: (scenario) => new SendingDespiteCapabilityProvider(scenario, "toolCalling"),
      failingCases: ["refuses unsupported"],
      reason: /a request needing toolCalling must be refused/,
    },
    {
      flaw: "refuses an unsupported request only after sending it",
      create: (scenario) => new RefusingAfterSendingProvider(scenario, "structuredOutput"),
      failingCases: ["refuses unsupported"],
      reason: /a structuredOutput request must not be sent/,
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
    // The refusal case has nothing to check when every capability is on, so it is skipped here
    // and covered by its own tests below.
    const fullCapabilities = await createFakeProviderForScenario({ replies: [] }).getCapabilities();
    const casesThatRun = CONFORMANCE_CASES.filter(
      (candidate) => skipReason(candidate, fullCapabilities) === undefined,
    );
    expect(casesThatRun).toHaveLength(CONFORMANCE_CASES.length - 1);
    for (const conformanceCase of casesThatRun) {
      await expect(runConformanceCase(fakeProviderFactory(), conformanceCase)).resolves.toEqual({
        status: "passed",
        skippedHalves: [],
      });
    }
  });

  it("accepts a stream that carries no usage when the provider opts in with streamUsage optional", async () => {
    const factory = brokenFactory(
      (scenario) => new StreamUsageRewritingProvider(scenario, noUsage),
      "optional",
    );

    await expect(runConformanceCase(factory, caseNamed("usage"))).resolves.toEqual({
      status: "passed",
      skippedHalves: [],
    });
  });

  it.each([
    ["wrong usage", wrongInputTokens, /stream usage must match the upstream/],
    ["a cost", withCost, /a stream never reports a cost/],
    ["usage twice", twice, /at most one usage event/],
  ])(
    "still fails a stream with %s when streamUsage is optional",
    async (_name, rewrite, reason) => {
      const factory = brokenFactory(
        (scenario) => new StreamUsageRewritingProvider(scenario, rewrite),
        "optional",
      );

      await expect(runConformanceCase(factory, caseNamed("usage"))).rejects.toThrow(reason);
    },
  );

  it("passes a stream that reports correct usage in both modes", async () => {
    for (const policy of ["required", "optional"] as const) {
      const factory = brokenFactory(
        (scenario) => new StreamUsageRewritingProvider(scenario, (usage) => [usage]),
        policy,
      );

      await expect(runConformanceCase(factory, caseNamed("usage"))).resolves.toMatchObject({
        status: "passed",
      });
    }
  });
});

describe("capability-aware skipping", () => {
  it("covers the twelve cases of spec 5.8 plus two extra cases, with distinct names", () => {
    const names = CONFORMANCE_CASES.map((conformanceCase) => conformanceCase.name);

    expect(names).toHaveLength(14);
    expect(new Set(names).size).toBe(14);
    // Cases 13 and 14 are additions beyond spec 5.8 (ADR-0006): the refusal case, and the streamed
    // tool calls case that P1-06 added.
    expect(names.slice(12)).toEqual([
      "refuses unsupported requests before sending",
      "streamed tool calls",
    ]);
  });

  it("skips the streamed tool calls case with a reason unless tools and streaming are both on", async () => {
    for (const capabilities of [{ streaming: false }, { toolCalling: false }] as const) {
      const outcome = await runConformanceCase(
        fakeProviderFactory({ capabilities }),
        caseNamed("streamed tool calls"),
      );

      expect(outcome).toEqual({
        status: "skipped",
        reason: expect.stringMatching(
          /does not declare the (streaming|toolCalling) capability/,
        ) as string,
      });
    }
  });

  it("reports the skipped parallel half of the streamed tool calls case that still passes", async () => {
    const outcome = await runConformanceCase(
      fakeProviderFactory({ capabilities: { parallelToolCalls: false } }),
      caseNamed("streamed tool calls"),
    );

    expect(outcome).toEqual({
      status: "passed",
      skippedHalves: [expect.stringMatching(/parallel half skipped.*parallelToolCalls/)],
    });
  });

  it("skips the refusal case with a reason when no capability is off", async () => {
    const outcome = await runConformanceCase(
      fakeProviderFactory(),
      caseNamed("refuses unsupported"),
    );

    expect(outcome).toEqual({
      status: "skipped",
      reason: expect.stringMatching(/nothing to refuse/) as string,
    });
  });

  it("passes the refusal case for a provider that refuses each off capability before sending", async () => {
    for (const capability of [
      "streaming",
      "toolCalling",
      "structuredOutput",
      "imageInput",
    ] as const) {
      await expect(
        runConformanceCase(
          fakeProviderFactory({ capabilities: { [capability]: false } }),
          caseNamed("refuses unsupported"),
        ),
      ).resolves.toMatchObject({ status: "passed" });
    }
  });

  it("reports the skipped streaming half of a case that still passes", async () => {
    const textOnly = fakeProviderFactory({ capabilities: { streaming: false } });
    const halfCases = ["timeout", "rate-limit", "authentication", "usage", "malformed"];

    for (const caseName of halfCases) {
      const outcome = await runConformanceCase(textOnly, caseNamed(caseName));

      expect(outcome, caseName).toEqual({
        status: "passed",
        skippedHalves: [expect.stringMatching(/streaming half skipped.*streaming capability/)],
      });
    }
  });

  it("fails a case that inspects requests when the provider cannot report them", async () => {
    const withoutObserver: ProviderFactory = (scenario) => ({
      provider: createFakeProviderForScenario(scenario),
    });

    await expect(runConformanceCase(withoutObserver, caseNamed("basic text"))).rejects.toThrow(
      /reports none/,
    );
    await expect(
      runConformanceCase(
        (scenario) => ({
          provider: createFakeProviderForScenario(scenario, {
            capabilities: { imageInput: false },
          }),
        }),
        caseNamed("refuses unsupported"),
      ),
    ).rejects.toThrow(/reports none/);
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
