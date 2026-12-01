import { inspect } from "node:util";
import { userMessage } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { AuthError, RateLimitError, UnavailableError } from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";
import { DEFAULT_RETRY_POLICY } from "./config.js";
import type { CallEvent } from "./ibm-gateway-provider.js";
import { TEST_API_KEY, startGatewayUnderTest } from "./testing/gateway-under-test.js";
import type { GatewayUnderTest, GatewayUnderTestOptions } from "./testing/gateway-under-test.js";
import { wireReplyFor } from "./testing/scenario-replies.js";
import type { MockReply } from "./testing/mock-gateway-server.js";

/** Real HTTP between the real provider and a local mock gateway, with retry timing faked. */

const CANARY = "sk-canary-4242-do-not-repeat";
const RETRY_AFTER_SECONDS = 3;
const TOO_LONG_RETRY_AFTER_SECONDS = DEFAULT_RETRY_POLICY.maxRetryAfterMs / 1000 + 1;
const MAX_RETRIES = DEFAULT_RETRY_POLICY.maxRetries;
const ATTEMPTS_WHEN_EXHAUSTED = MAX_RETRIES + 1;
const PING: ModelRequest = { messages: [userMessage("ping")] };

const okReply: MockReply = wireReplyFor({
  kind: "text",
  text: "pong",
  usage: { inputTokens: 5, outputTokens: 1 },
});

const failureBody = (status: number): MockReply => ({
  kind: "respond",
  status,
  json: { error: { message: `upstream echoed ${CANARY}` } },
});

const started: GatewayUnderTest[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map(({ gateway }) => gateway.dispose()));
});

interface Harness extends GatewayUnderTest {
  readonly sleeps: number[];
  readonly events: CallEvent[];
}

/** Retry waits are recorded instead of slept, and jitter is fixed at zero. */
async function start(
  replies: readonly MockReply[],
  options: Omit<GatewayUnderTestOptions, "replies"> = {},
): Promise<Harness> {
  const sleeps: number[] = [];
  const events: CallEvent[] = [];
  const under = await startGatewayUnderTest({
    ...options,
    replies,
    dependencies: {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0,
      onCall: (event) => events.push(event),
      ...options.dependencies,
    },
  });
  started.push(under);
  return { ...under, sleeps, events };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

/** Everything a failure exposes: message, stack, cause chain and own properties. */
function dump(value: unknown): string {
  return inspect(value, { depth: null, showHidden: true });
}

describe("IbmGatewayProvider over HTTP: retry", () => {
  it("recovers from a 429 and waits at least the Retry-After", async () => {
    const harness = await start([
      {
        kind: "respond",
        status: 429,
        headers: { "retry-after": String(RETRY_AFTER_SECONDS) },
        json: {},
      },
      okReply,
    ]);

    const response = await harness.provider.generate(PING);

    expect(response.message.content).toEqual([{ type: "text", text: "pong" }]);
    expect(harness.gateway.requests).toHaveLength(2);
    expect(harness.sleeps).toEqual([RETRY_AFTER_SECONDS * 1000]);
  });

  it("recovers from a 503", async () => {
    const harness = await start([failureBody(503), okReply]);

    const response = await harness.provider.generate(PING);

    expect(response.finishReason).toBe("stop");
    expect(harness.gateway.requests).toHaveLength(2);
    expect(harness.sleeps).toHaveLength(1);
  });

  it("throws UnavailableError after exactly maxRetries + 1 requests of a persistent 503", async () => {
    const harness = await start(
      Array.from({ length: ATTEMPTS_WHEN_EXHAUSTED + 2 }, () => failureBody(503)),
    );

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(UnavailableError);
    expect(harness.gateway.requests).toHaveLength(ATTEMPTS_WHEN_EXHAUSTED);
    expect(harness.sleeps).toHaveLength(MAX_RETRIES);
  });

  it("does not retry a 401", async () => {
    const harness = await start([failureBody(401), okReply]);

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(AuthError);
    expect(harness.gateway.requests).toHaveLength(1);
    expect(harness.sleeps).toEqual([]);
  });

  it("does not wait out a Retry-After above the configured limit", async () => {
    const harness = await start([
      {
        kind: "respond",
        status: 429,
        headers: { "retry-after": String(TOO_LONG_RETRY_AFTER_SECONDS) },
        json: {},
      },
    ]);

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(RateLimitError);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("reports a connection reset in the middle of the body as unavailable", async () => {
    const harness = await start(
      Array.from({ length: ATTEMPTS_WHEN_EXHAUSTED }, () => ({ kind: "reset-mid-body" as const })),
    );

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(UnavailableError);
    // A reset is transient, so it is retried like a 503 before the error surfaces.
    expect(harness.gateway.requests).toHaveLength(ATTEMPTS_WHEN_EXHAUSTED);
  });
});

describe("IbmGatewayProvider over HTTP: request", () => {
  it("sends the bearer key and JSON body to /v1/chat/completions", async () => {
    const harness = await start([okReply]);

    await harness.provider.generate(PING);

    const [request] = harness.gateway.requests;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(request?.headers["content-type"]).toBe("application/json");
  });

  it("is refused by the mock when the key is wrong, which proves the header is checked", async () => {
    const harness = await start([okReply], { config: { apiKey: "sk-test-wrong-key" } });

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(AuthError);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("handles trailing slashes on the base URL", async () => {
    const harness = await start([okReply], { baseUrlSuffix: "//" });

    await harness.provider.generate(PING);

    expect(harness.gateway.requests[0]?.path).toBe("/v1/chat/completions");
  });
});

describe("IbmGatewayProvider over HTTP: secrets", () => {
  it.each([
    ["400", 400],
    ["401", 401],
    ["429", 429],
    ["503", 503],
  ])("keeps a secret in a %s body out of the error and the call events", async (_label, status) => {
    const harness = await start(
      Array.from({ length: ATTEMPTS_WHEN_EXHAUSTED }, () => failureBody(status)),
    );

    const failure = await failureOf(harness.provider.generate(PING));

    const exposed = `${dump(failure)}${dump(harness.events)}${JSON.stringify(harness.events)}`;
    expect(exposed).not.toContain(CANARY);
    expect(exposed).not.toContain(TEST_API_KEY);
    expect(harness.events.length).toBeGreaterThan(0);
  });
});
