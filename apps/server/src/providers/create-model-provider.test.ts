import type { HttpClient, ModelRequest } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import type { GatewayConfig } from "../config/app-config.js";
import { createLogger } from "../logging/create-logger.js";
import { createModelProvider, modelIdOf } from "./create-model-provider.js";
import { createProviderCallLogger } from "./log-provider-call.js";

// The package root does not re-export the request type, so derive it from the client.
type HttpPostRequest = Parameters<HttpClient["post"]>[0];

const FAKE_API_KEY = "sk-fake-gateway-key-do-not-leak";
const MODEL = "claude-sonnet-5-5";
const HTTP_UNAUTHORIZED = 401;

const gateway: GatewayConfig = {
  provider: "ibm-gateway",
  baseUrl: "https://gateway.test/",
  apiKey: FAKE_API_KEY,
  model: MODEL,
  timeoutMs: 1_000,
  maxRetries: 0,
};

const PING: ModelRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
};

/** These tests only call `generate`. */
const openStreamNotUsed: HttpClient["openStream"] = () =>
  Promise.reject(new Error("openStream is not used by generate"));

/** Answers 401 with a body that echoes the key, the way a misbehaving gateway might. */
function echoingHttpClient(requests: HttpPostRequest[]): HttpClient {
  return {
    openStream: openStreamNotUsed,
    post: (request) => {
      requests.push(request);
      return Promise.resolve({
        status: HTTP_UNAUTHORIZED,
        text: JSON.stringify({ error: { message: `Invalid key ${FAKE_API_KEY}` } }),
        headers: { get: () => null },
      });
    },
  };
}

describe("modelIdOf", () => {
  it("is the configured model when a gateway is selected, and null otherwise", () => {
    expect(modelIdOf(gateway)).toBe(MODEL);
    expect(modelIdOf({ provider: undefined, timeoutMs: 1_000, maxRetries: 2 })).toBeNull();
  });
});

describe("createModelProvider", () => {
  it("returns no provider when MODEL_PROVIDER is unset", () => {
    const provider = createModelProvider({ provider: undefined, timeoutMs: 1_000, maxRetries: 2 });

    expect(provider).toBeUndefined();
  });

  it("creates the IBM gateway provider and sends the configured model", async () => {
    const requests: HttpPostRequest[] = [];
    const provider = createModelProvider(gateway, { http: echoingHttpClient(requests) });

    expect(provider?.id).toBe("ibm-gateway");
    await provider?.generate(PING).catch(() => undefined);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://gateway.test/v1/chat/completions");
    expect(JSON.parse(requests[0]?.body ?? "{}")).toMatchObject({ model: MODEL });
  });

  it("does not retry a transient failure when maxRetries is 0", async () => {
    const requests: HttpPostRequest[] = [];
    const unavailable: HttpClient = {
      openStream: openStreamNotUsed,
      post: (request) => {
        requests.push(request);
        return Promise.resolve({ status: 503, text: "{}", headers: { get: () => null } });
      },
    };
    const provider = createModelProvider(gateway, { http: unavailable });

    await provider?.generate(PING).catch(() => undefined);

    expect(requests).toHaveLength(1);
  });

  it("keeps a key planted in an error body out of logs and thrown errors", async () => {
    const lines: string[] = [];
    const logger = createLogger(
      { level: "debug", secretValues: [FAKE_API_KEY] },
      { write: (line) => lines.push(line) },
    );
    const provider = createModelProvider(gateway, {
      http: echoingHttpClient([]),
      onCall: createProviderCallLogger(logger),
    });

    const failure = await provider?.generate(PING).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain(FAKE_API_KEY);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("")).not.toContain(FAKE_API_KEY);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      providerId: "ibm-gateway",
      model: MODEL,
      status: HTTP_UNAUTHORIZED,
      attempt: 1,
    });
  });
});
