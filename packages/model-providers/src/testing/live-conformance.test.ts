import type { ToolCall } from "@anton/domain";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { AuthError, InvalidRequestError, MalformedResponseError } from "../contracts/index.js";
import type { ModelProvider, ModelRequest } from "../contracts/index.js";
import { FakeProvider } from "../fake/fake-provider.js";
import type { FakeScript } from "../fake/fake-provider.js";
import { CONFORMANCE_CASES, LIVE_EXCLUDED_CASES } from "./conformance-cases.js";
import { ECHO_TOOL } from "./conformance-tools.js";
import { scriptForReply } from "./fake-provider-factory.js";
import {
  NESTED_SCHEMA_REJECTED,
  liveNestedStructuredOutput,
  liveSystemRoleAndTokenLimit,
  liveToolHistoryWithoutTools,
} from "./live-only-checks.js";
import { FAKE_API_KEY, STREAMED_FIXTURE_MAYBE_WRONG } from "./live-verifications.js";
import { runLiveCheck, runLiveConformanceCase } from "./run-conformance-suite.js";
import type { LiveProviderEnvironment, LiveVerify, ScenarioReply } from "./scenarios.js";

const USAGE = { inputTokens: 12, outputTokens: 6 };
const ECHO_CALL: ToolCall = {
  id: "call_echo_1",
  name: ECHO_TOOL.name,
  arguments: { text: "ping" },
};
const CLOCK_CALL: ToolCall = { id: "call_clock_1", name: "clock.now", arguments: {} };
const FLAT_ANSWER = JSON.stringify({ city: "Berlin", population: 3_700_000 });
const NESTED_ANSWER = JSON.stringify({
  city: "Berlin",
  location: { country: "Germany", coordinates: { latitude: 52.52, longitude: 13.4 } },
});

const text = (answer: string): ScenarioReply => ({ kind: "text", text: answer, usage: USAGE });
const toolCalls = (...calls: ToolCall[]): ScenarioReply => ({
  kind: "tool-calls",
  toolCalls: calls,
  usage: USAGE,
});
const authFailure = (): ScenarioReply => ({ kind: "auth-failure", upstreamBody: "refused" });

function fakeWith(...replies: ScenarioReply[]): FakeProvider {
  const fake = new FakeProvider();
  for (const reply of replies) {
    fake.enqueue(scriptForReply(reply));
  }
  return fake;
}

/** An environment whose real-gateway stand-in answers from a script, and whose fake key is refused. */
function fakeEnvironment(
  replies: ScenarioReply[],
  keyProvider: FakeProvider = fakeWith(authFailure(), authFailure()),
): { environment: LiveProviderEnvironment; fake: FakeProvider; notes: string[] } {
  const fake = fakeWith(...replies);
  return {
    environment: { provider: fake, withApiKey: () => keyProvider },
    fake,
    notes: [],
  };
}

async function runCheck(
  check: LiveVerify,
  replies: ScenarioReply[],
  keyProvider?: FakeProvider,
): Promise<string[]> {
  const { environment, notes } = fakeEnvironment(replies, keyProvider);
  await runLiveCheck(check, environment, (message, type) => {
    notes.push(`${type ?? "notice"}: ${message}`);
    return Promise.resolve();
  });
  return notes;
}

/** What each shared live check needs the stand-in gateway to answer, one reply list per case. */
const DRY_RUN_REPLIES: ReadonlyMap<string, ScenarioReply[]> = new Map([
  ["basic text request", [text("The sea is wide.")]],
  ["streaming text", [text("The sea is wide.")]],
  ["tool call and tool result continuation", [toolCalls(ECHO_CALL), text("You said ping.")]],
  ["multiple tool calls in one answer", [toolCalls(ECHO_CALL, CLOCK_CALL)]],
  ["structured output", [text(FLAT_ANSWER)]],
  ["streamed tool calls", [toolCalls(ECHO_CALL)]],
  ["usage normalization", [text("The sea is wide."), text("The sea is wide.")]],
  ["cancellation", [text("1\n2\n3\n4\n5\n6\n7\n8")]],
  ["authentication failure", []],
]);

describe("live conformance coverage", () => {
  it("gives every case a live check or a reason it has none", () => {
    for (const conformanceCase of CONFORMANCE_CASES) {
      const hasLiveCheck = conformanceCase.liveVerify !== undefined;
      const reason = LIVE_EXCLUDED_CASES.get(conformanceCase.name);

      expect(
        hasLiveCheck !== (reason !== undefined),
        `"${conformanceCase.name}" needs exactly one of liveVerify and a LIVE_EXCLUDED_CASES reason`,
      ).toBe(true);
      expect(reason ?? "x").not.toBe("");
    }
  });

  it("lists no excluded case that does not exist", () => {
    const names = new Set(CONFORMANCE_CASES.map((conformanceCase) => conformanceCase.name));

    for (const excluded of LIVE_EXCLUDED_CASES.keys()) {
      expect(names.has(excluded), `"${excluded}" is excluded but is not a case`).toBe(true);
    }
  });

  it("excludes exactly the cases that need a scripted reply or never reach the network", () => {
    expect([...LIVE_EXCLUDED_CASES.keys()].sort()).toEqual(
      [
        "image input",
        "malformed or truncated response",
        "rate-limit handling",
        "refuses unsupported requests before sending",
        "timeout handling",
      ].sort(),
    );
  });

  it("has a dry run for every case that has a live check", () => {
    const withLiveCheck = CONFORMANCE_CASES.filter(({ liveVerify }) => liveVerify !== undefined);

    expect([...DRY_RUN_REPLIES.keys()].sort()).toEqual(
      withLiveCheck.map(({ name }) => name).sort(),
    );
  });
});

describe("every live check, run against a scripted stand-in for the gateway", () => {
  for (const conformanceCase of CONFORMANCE_CASES) {
    const replies = DRY_RUN_REPLIES.get(conformanceCase.name);
    if (replies === undefined) {
      continue;
    }
    it(conformanceCase.name, async () => {
      const { environment } = fakeEnvironment(replies);

      const outcome = await runLiveConformanceCase(conformanceCase, environment, () =>
        Promise.resolve(),
      );

      expect(outcome).toEqual({ status: "passed", skippedHalves: [] });
    });
  }

  it("reports an excluded case as skipped with its reason and sends nothing", async () => {
    const { environment, fake } = fakeEnvironment([]);
    const excluded = CONFORMANCE_CASES.find(({ name }) => name === "timeout handling");

    const outcome = await runLiveConformanceCase(
      excluded as (typeof CONFORMANCE_CASES)[number],
      environment,
      () => Promise.resolve(),
    );

    expect(outcome).toEqual({
      status: "skipped",
      reason: expect.stringMatching(/stalls/) as string,
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("skips a case whose capability the provider lacks", async () => {
    const environment: LiveProviderEnvironment = {
      provider: new FakeProvider({ capabilities: { toolCalling: false } }),
      withApiKey: () => new FakeProvider(),
    };
    const roundTrip = CONFORMANCE_CASES.find(({ name }) => name.startsWith("tool call and tool"));

    const outcome = await runLiveConformanceCase(
      roundTrip as (typeof CONFORMANCE_CASES)[number],
      environment,
      () => Promise.resolve(),
    );

    expect(outcome).toMatchObject({ status: "skipped" });
  });
});

function liveCheckOf(name: string): LiveVerify {
  const found = CONFORMANCE_CASES.find((candidate) => candidate.name.includes(name))?.liveVerify;
  if (found === undefined) {
    throw new Error(`No live check for "${name}"`);
  }
  return found;
}

describe("live checks on a misbehaving gateway", () => {
  it("warns, and still passes, when the model calls only one of two tools", async () => {
    const notes = await runCheck(liveCheckOf("multiple tool calls"), [toolCalls(ECHO_CALL)]);

    expect(notes).toEqual([
      expect.stringMatching(/^warning: .*only one of the two tools/) as string,
    ]);
  });

  it("fails a tool call whose arguments do not fit the tool schema", async () => {
    const badCall = { ...ECHO_CALL, arguments: { text: 42 } };

    await expect(
      runCheck(liveCheckOf("tool call and tool result"), [toolCalls(badCall)]),
    ).rejects.toThrow(/fit the tool's schema/);
  });

  it("fails a tool call that names a tool nobody offered", async () => {
    const unknown = { ...ECHO_CALL, name: "demo__echo" };

    await expect(
      runCheck(liveCheckOf("multiple tool calls"), [toolCalls(unknown)]),
    ).rejects.toThrow(/offered tool/);
  });

  it("fails two tool calls that share an ID", async () => {
    const sameId = { ...CLOCK_CALL, id: ECHO_CALL.id };

    await expect(
      runCheck(liveCheckOf("multiple tool calls"), [toolCalls(ECHO_CALL, sameId)]),
    ).rejects.toThrow(/IDs must be unique/);
  });

  it("fails an empty answer", async () => {
    await expect(runCheck(liveCheckOf("basic text"), [text("  ")])).rejects.toThrow(
      /must not be empty/,
    );
  });

  it("fails structured output that does not fit the schema", async () => {
    await expect(
      runCheck(liveCheckOf("structured output"), [text(JSON.stringify({ city: "Berlin" }))]),
    ).rejects.toThrow(/must fit the requested schema/);
  });

  it("fails structured output that is not JSON without quoting the answer", async () => {
    const failure = await runCheck(liveCheckOf("structured output"), [text("secret prose")]).then(
      () => undefined,
      (error: unknown) => error as Error,
    );

    expect(failure?.message).toMatch(/not JSON/);
    expect(failure?.message).not.toContain("secret prose");
  });

  it("fails usage that reports no tokens", async () => {
    const empty: ScenarioReply = {
      kind: "text",
      text: "ok",
      usage: { inputTokens: 0, outputTokens: 0 },
    };

    await expect(runCheck(liveCheckOf("usage"), [empty])).rejects.toThrow(/input tokens/);
  });

  it("records that a stream carried no usage instead of failing", async () => {
    const fake = new FakeProvider();
    fake.enqueue(scriptForReply(text("Sea.")));
    const streamWithoutUsage: FakeScript = [
      { type: "text-delta", text: "Sea." },
      { type: "done", finishReason: "stop" },
    ];
    fake.enqueue(streamWithoutUsage);

    const notes: string[] = [];
    await runLiveCheck(
      liveCheckOf("usage"),
      { provider: fake, withApiKey: () => fake },
      (message) => {
        notes.push(message);
        return Promise.resolve();
      },
    );

    expect(notes).toContain("stream usage present: no");
    expect(notes).toContain("generate cost reported: no");
  });

  it("fails a cancellation that ends the stream without an error", async () => {
    const inner = new FakeProvider();
    inner.enqueue([
      { type: "text-delta", text: "1" },
      { type: "done", finishReason: "stop" },
    ]);
    // Drops the caller's signal, like a provider that ignores aborts.
    const provider: ModelProvider = {
      id: inner.id,
      getCapabilities: () => inner.getCapabilities(),
      generate: (request) => inner.generate(request),
      stream: (request) => inner.stream(request),
    };

    await expect(
      runLiveCheck(liveCheckOf("cancellation"), { provider, withApiKey: () => provider }, () =>
        Promise.resolve(),
      ),
    ).rejects.toThrow(/error event/);
  });

  it("fails an authentication failure that is not an AuthError", async () => {
    const wrongKind = new FakeProvider();
    wrongKind.enqueue([{ type: "error", error: new InvalidRequestError("bad") }]);

    await expect(runCheck(liveCheckOf("authentication"), [], wrongKind)).rejects.toThrow();
  });

  it("fails an authentication error that shows the key", async () => {
    const leaking = new FakeProvider();
    leaking.enqueue([{ type: "error", error: new AuthError(`rejected ${FAKE_API_KEY}`) }]);

    await expect(runCheck(liveCheckOf("authentication"), [], leaking)).rejects.toThrow(
      /must not repeat/,
    );
  });

  it("uses a different key provider for the authentication check", async () => {
    const { environment, fake } = fakeEnvironment([]);

    await runLiveCheck(liveCheckOf("authentication"), environment, () => Promise.resolve());

    expect(fake.requests).toHaveLength(0);
  });
});

describe("streamed tool calls on a gateway that streams something unexpected", () => {
  it("points at the synthetic fixture when the stream is malformed", async () => {
    const malformed = new FakeProvider();
    malformed.enqueue([{ type: "error", error: new MalformedResponseError("bad chunk") }]);

    await expect(
      runLiveCheck(
        liveCheckOf("streamed tool calls"),
        { provider: malformed, withApiKey: () => malformed },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow(STREAMED_FIXTURE_MAYBE_WRONG);
  });

  it("fails an answer with no tool call", async () => {
    await expect(
      runCheck(liveCheckOf("streamed tool calls"), [text("no tools used")]),
    ).rejects.toThrow();
  });
});

describe("live-only checks of the open ADR items", () => {
  it("accepts a nested strict schema answer that fits", async () => {
    await expect(runCheck(liveNestedStructuredOutput, [text(NESTED_ANSWER)])).resolves.toEqual([]);
  });

  it("reports a rejected nested schema as the ADR-0010 open item", async () => {
    const rejecting = new FakeProvider();
    rejecting.enqueue([{ type: "error", error: new InvalidRequestError("schema") }]);

    await expect(
      runLiveCheck(
        liveNestedStructuredOutput,
        { provider: rejecting, withApiKey: () => rejecting },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow(NESTED_SCHEMA_REJECTED);
  });

  it("fails a nested answer that drops a level", async () => {
    await expect(
      runCheck(liveNestedStructuredOutput, [
        text(JSON.stringify({ city: "Berlin", location: {} })),
      ]),
    ).rejects.toThrow(/must fit the requested schema/);
  });

  it("sends a tool history with no declared tools and records that it was accepted", async () => {
    const { environment, fake } = fakeEnvironment([text("done")]);
    const notes: string[] = [];

    await runLiveCheck(liveToolHistoryWithoutTools, environment, (message) => {
      notes.push(message);
      return Promise.resolve();
    });

    const [request] = fake.requests as ModelRequest[];
    expect(request?.tools).toBeUndefined();
    expect(request?.messages.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(notes).toEqual([expect.stringMatching(/accepted/) as string]);
  });

  it("records a rejected tool history as a warning instead of failing", async () => {
    const rejecting = new FakeProvider();
    rejecting.enqueue([{ type: "error", error: new InvalidRequestError("no tools") }]);
    const notes: string[] = [];

    await runLiveCheck(
      liveToolHistoryWithoutTools,
      { provider: rejecting, withApiKey: () => rejecting },
      (message, type) => {
        notes.push(`${type ?? "notice"}: ${message}`);
        return Promise.resolve();
      },
    );

    expect(notes).toEqual([expect.stringMatching(/^warning: .*rejected/) as string]);
  });

  it("fails a tool history that dies of anything but an invalid request", async () => {
    const broken = new FakeProvider();
    broken.enqueue([{ type: "error", error: new AuthError("nope") }]);

    await expect(
      runLiveCheck(
        liveToolHistoryWithoutTools,
        { provider: broken, withApiKey: () => broken },
        () => Promise.resolve(),
      ),
    ).rejects.toBeInstanceOf(AuthError);
  });

  it("sends a system message with an output cap", async () => {
    const { environment, fake } = fakeEnvironment([text("Blue")]);

    await runLiveCheck(liveSystemRoleAndTokenLimit, environment, () => Promise.resolve());

    const [request] = fake.requests as ModelRequest[];
    expect(request?.messages[0]?.role).toBe("system");
    expect(request?.limits?.maxOutputTokens).toBeGreaterThan(0);
  });

  it("fails an answer longer than the cap it was given", async () => {
    const over: ScenarioReply = {
      kind: "text",
      text: "Blue",
      usage: { inputTokens: 5, outputTokens: 500 },
    };

    await expect(runCheck(liveSystemRoleAndTokenLimit, [over])).rejects.toThrow(/output cap/);
  });
});

describe("live checks on gateways that a stub could satisfy", () => {
  function failureOf(
    check: LiveVerify,
    provider: ModelProvider,
    keyProvider: ModelProvider = provider,
  ): Promise<Error | undefined> {
    return runLiveCheck(check, { provider, withApiKey: () => keyProvider }, () =>
      Promise.resolve(),
    ).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
  }

  function scripted(...scripts: FakeScript[]): FakeProvider {
    const fake = new FakeProvider();
    for (const script of scripts) {
      fake.enqueue(script);
    }
    return fake;
  }

  const usageEvent = { type: "usage", usage: USAGE } as const;
  const done = { type: "done", finishReason: "stop" } as const;
  const failsAuth: FakeScript = [{ type: "error", error: new AuthError("refused") }];

  it("fails a stream that carries no text", async () => {
    const failure = await failureOf(liveCheckOf("streaming text"), scripted([done]));

    expect(failure?.message).toMatch(/must not be empty/);
  });

  it("fails a stream that ends in an error", async () => {
    const failure = await failureOf(
      liveCheckOf("streaming text"),
      scripted([
        { type: "text-delta", text: "Sea." },
        { type: "error", error: new MalformedResponseError("x") },
      ]),
    );

    expect(failure?.message).toMatch(/exactly one done or error|finish reason stop/);
  });

  it("fails a stream with two usage events", async () => {
    const failure = await failureOf(
      liveCheckOf("usage"),
      scripted(scriptForReply(text("Sea.")), [
        { type: "text-delta", text: "Sea." },
        usageEvent,
        usageEvent,
        done,
      ]),
    );

    expect(failure?.message).toMatch(/at most one usage event/);
  });

  it("fails a stream whose usage reports zero tokens", async () => {
    const failure = await failureOf(
      liveCheckOf("usage"),
      scripted(scriptForReply(text("Sea.")), [
        { type: "text-delta", text: "Sea." },
        { type: "usage", usage: { inputTokens: 0, outputTokens: 0 } },
        done,
      ]),
    );

    expect(failure?.message).toMatch(/streamed input tokens/);
  });

  it("fails zero output tokens on generate", async () => {
    const zero: ScenarioReply = {
      kind: "text",
      text: "ok",
      usage: { inputTokens: 5, outputTokens: 0 },
    };

    await expect(runCheck(liveCheckOf("usage"), [zero])).rejects.toThrow(/output tokens/);
  });

  it("fails a tool round trip whose final answer is empty", async () => {
    await expect(
      runCheck(liveCheckOf("tool call and tool result"), [toolCalls(ECHO_CALL), text("")]),
    ).rejects.toThrow(/after the tool result must not be empty/);
  });

  it("fails a tool round trip whose second leg ends in another tool call", async () => {
    await expect(
      runCheck(liveCheckOf("tool call and tool result"), [
        toolCalls(ECHO_CALL),
        toolCalls({ ...ECHO_CALL, id: "call_echo_2" }),
      ]),
    ).rejects.toThrow(/model must answer/);
  });

  /** Drops the caller's signal, like a provider that ignores aborts. */
  function ignoringAborts(inner: FakeProvider): ModelProvider {
    return {
      id: inner.id,
      getCapabilities: () => inner.getCapabilities(),
      generate: (request) => inner.generate(request),
      stream: (request) => inner.stream(request),
    };
  }

  it("fails a cancellation whose stream ends in done instead of CancelledError", async () => {
    const failure = await failureOf(
      liveCheckOf("cancellation"),
      ignoringAborts(scripted([{ type: "text-delta", text: "1" }, done])),
    );

    expect(failure?.message).toMatch(/must end with an error event/);
  });

  it("fails a cancellation that ends in an error of another kind", async () => {
    const failure = await failureOf(
      liveCheckOf("cancellation"),
      ignoringAborts(
        scripted([
          { type: "text-delta", text: "1" },
          { type: "error", error: new MalformedResponseError("x") },
        ]),
      ),
    );

    expect(failure?.message).toMatch(/must end with a CancelledError/);
  });

  it("fails when the gateway accepts the fake key", async () => {
    const accepting = scripted(scriptForReply(text("hello")));

    const failure = await failureOf(liveCheckOf("authentication"), accepting, accepting);

    expect(failure?.message).toMatch(/expected to fail/);
  });

  it("fails when the stream half accepts the fake key", async () => {
    const half = scripted(failsAuth, scriptForReply(text("hello")));

    const failure = await failureOf(liveCheckOf("authentication"), half, half);

    expect(failure?.message).toMatch(/must end with an error event/);
  });
});

describe("a failing live check never quotes model output", () => {
  const CANARY = "canary-model-output-7731";

  async function failureOfCheck(check: LiveVerify, ...scripts: FakeScript[]): Promise<Error> {
    const fake = new FakeProvider();
    for (const script of scripts) {
      fake.enqueue(script);
    }
    const failure = await runLiveCheck(check, { provider: fake, withApiKey: () => fake }, () =>
      Promise.resolve(),
    ).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    if (failure === undefined) {
      throw new Error("expected the live check to fail");
    }
    return failure;
  }

  function expectNoCanary(failure: Error): void {
    expect(failure.message).not.toContain(CANARY);
    expect(inspect(failure, { depth: 6 })).not.toContain(CANARY);
  }

  it("keeps a canary in the text out of a plain-answer failure", async () => {
    const failure = await failureOfCheck(liveCheckOf("basic text"), [
      { type: "text-delta", text: CANARY },
      { type: "done", finishReason: "length" },
    ]);

    expectNoCanary(failure);
  });

  it("keeps a canary in a tool call ID and arguments out of a schema failure", async () => {
    const call: ToolCall = { id: CANARY, name: ECHO_TOOL.name, arguments: { text: CANARY, n: 1 } };

    const failure = await failureOfCheck(
      liveCheckOf("tool call and tool result"),
      scriptForReply(toolCalls({ ...call, arguments: { text: 42, canary: CANARY } })),
    );

    expectNoCanary(failure);
  });

  it("keeps a canary in the fragments of a streamed call out of the failure", async () => {
    const call: ToolCall = { id: CANARY, name: ECHO_TOOL.name, arguments: { text: "ping" } };

    const failure = await failureOfCheck(liveCheckOf("streamed tool calls"), [
      { type: "tool-call-delta", toolCallId: CANARY, name: ECHO_TOOL.name, argumentsDelta: CANARY },
      { type: "tool-call-complete", toolCall: call },
      { type: "done", finishReason: "tool_calls" },
    ]);

    expectNoCanary(failure);
    expect(failure.message).toMatch(/1 fragments/);
  });

  it("keeps a canary in an accepted fake-key answer out of the auth failure", async () => {
    const failure = await failureOfCheck(
      liveCheckOf("authentication"),
      scriptForReply(text(CANARY)),
    );

    expectNoCanary(failure);
  });

  it("keeps a canary out of a wrong-kind auth failure", async () => {
    const failure = await failureOfCheck(liveCheckOf("authentication"), [
      { type: "error", error: new InvalidRequestError(CANARY) },
    ]);

    expectNoCanary(failure);
  });
});
