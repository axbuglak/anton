import { userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { AuthError } from "../../../contracts/index.js";
import type { HttpClient, HttpPostRequest, HttpPostResponse } from "../http-client.js";
import { MAX_LIVE_OUTPUT_TOKENS } from "./budgeted-provider.js";
import {
  LIVE_ENV_NAMES,
  LIVE_MAX_STREAM_DURATION_MS,
  LiveGatewayConfigError,
  MAX_LIVE_TIMEOUT_MS,
  createLiveGateway,
  readLiveGatewayConfig,
} from "./live-gateway.js";

const KEY = "sk-live-secret-key-0000";
const COMPLETE_ENV = {
  IBM_GATEWAY_BASE_URL: "https://gateway.example.test",
  IBM_GATEWAY_API_KEY: KEY,
  IBM_GATEWAY_MODEL: "test-model",
};

function messageOf(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the call to throw");
}

describe("readLiveGatewayConfig", () => {
  it("builds a config without retry from the three required variables", () => {
    const config = readLiveGatewayConfig(COMPLETE_ENV);

    expect(config).toMatchObject({
      baseUrl: COMPLETE_ENV.IBM_GATEWAY_BASE_URL,
      apiKey: KEY,
      model: "test-model",
      retry: { maxRetries: 0 },
    });
  });

  it.each(Object.values(LIVE_ENV_NAMES).slice(0, 3))("requires %s", (name) => {
    const env = { ...COMPLETE_ENV, [name]: undefined };

    expect(() => readLiveGatewayConfig(env)).toThrow(LiveGatewayConfigError);
    expect(messageOf(() => readLiveGatewayConfig(env))).toContain(`missing: ${name}`);
  });

  it("names every missing variable, treating blank values as missing", () => {
    const message = messageOf(() => readLiveGatewayConfig({ IBM_GATEWAY_API_KEY: "  " }));

    for (const name of Object.values(LIVE_ENV_NAMES).slice(0, 3)) {
      expect(message).toContain(name);
    }
  });

  it("has no default host", () => {
    const withoutUrl = { ...COMPLETE_ENV, IBM_GATEWAY_BASE_URL: undefined };

    expect(() => readLiveGatewayConfig(withoutUrl)).toThrow(/missing: IBM_GATEWAY_BASE_URL/);
  });

  it("caps the timeout and defaults it when absent", () => {
    const capped = readLiveGatewayConfig({ ...COMPLETE_ENV, IBM_GATEWAY_TIMEOUT_MS: "900000" });
    const defaulted = readLiveGatewayConfig(COMPLETE_ENV);

    expect(capped.timeoutMs).toBe(MAX_LIVE_TIMEOUT_MS);
    expect(defaulted.timeoutMs).toBeLessThanOrEqual(MAX_LIVE_TIMEOUT_MS);
  });

  it.each(["abc", "0", "-5", "1.5"])("rejects the timeout %s", (timeout) => {
    expect(() =>
      readLiveGatewayConfig({ ...COMPLETE_ENV, IBM_GATEWAY_TIMEOUT_MS: timeout }),
    ).toThrow(/invalid: IBM_GATEWAY_TIMEOUT_MS/);
  });

  it("rejects an unusable base URL or key by name", () => {
    expect(() =>
      readLiveGatewayConfig({ ...COMPLETE_ENV, IBM_GATEWAY_BASE_URL: "not a url" }),
    ).toThrow(/invalid: IBM_GATEWAY_BASE_URL/);
    expect(() =>
      readLiveGatewayConfig({ ...COMPLETE_ENV, IBM_GATEWAY_API_KEY: "has space" }),
    ).toThrow(/invalid: IBM_GATEWAY_API_KEY/);
  });

  it("bounds a stream by a total duration and a request by the capped timeout", () => {
    const config = readLiveGatewayConfig(COMPLETE_ENV);

    expect(config.maxStreamDurationMs).toBe(LIVE_MAX_STREAM_DURATION_MS);
    expect(config.maxStreamDurationMs).toBe(60_000);
    expect(config.timeoutMs).toBe(30_000);
  });

  it.each(["http://gateway.example.test", "http://192.168.1.5:4000"])(
    "rejects plain http on a non-loopback host (%s) without echoing it",
    (baseUrl) => {
      const env = { ...COMPLETE_ENV, IBM_GATEWAY_BASE_URL: baseUrl };

      const message = messageOf(() => readLiveGatewayConfig(env));

      expect(message).toContain("invalid: IBM_GATEWAY_BASE_URL");
      expect(message).not.toContain(baseUrl);
      expect(message).not.toContain("example.test");
    },
  );

  it.each(["http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000"])(
    "allows plain http on loopback (%s)",
    (baseUrl) => {
      const config = readLiveGatewayConfig({ ...COMPLETE_ENV, IBM_GATEWAY_BASE_URL: baseUrl });

      expect(config.baseUrl).toBe(baseUrl);
    },
  );

  it("never echoes a value in an error", () => {
    const secretEnv = {
      IBM_GATEWAY_BASE_URL: "https://user:hunter2@gateway.example.test",
      IBM_GATEWAY_API_KEY: "bad key with spaces",
      IBM_GATEWAY_MODEL: "test-model",
      IBM_GATEWAY_TIMEOUT_MS: "oops",
    };

    const message = messageOf(() => readLiveGatewayConfig(secretEnv));

    for (const value of Object.values(secretEnv)) {
      expect(message).not.toContain(value);
    }
    expect(message).not.toContain("hunter2");
  });
});

/** A client that records what it was asked and answers every request with the given status. */
function recordingHttp(status: number): { http: HttpClient; requests: HttpPostRequest[] } {
  const requests: HttpPostRequest[] = [];
  const http: HttpClient = {
    post(request): Promise<HttpPostResponse> {
      requests.push(request);
      return Promise.resolve({ status, headers: { get: () => null }, text: "{}" });
    },
    openStream() {
      return Promise.reject(new Error("not used"));
    },
  };
  return { http, requests };
}

describe("createLiveGateway", () => {
  it("needs no variable until a test asks for the provider", () => {
    const gateway = createLiveGateway({});

    expect(gateway.summary()).toBeUndefined();
    expect(() => gateway.environment.provider).toThrow(LiveGatewayConfigError);
  });

  it("sends the fake key through the same budget, and never retries a refusal", async () => {
    const { http, requests } = recordingHttp(401);
    const gateway = createLiveGateway(COMPLETE_ENV, http);
    const fakeKeyProvider = gateway.environment.withApiKey("sk-fake-key-1111");

    await expect(
      fakeKeyProvider.generate({ messages: [userMessage("hi")] }),
    ).rejects.toBeInstanceOf(AuthError);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers["Authorization"]).toBe("Bearer sk-fake-key-1111");
    expect(gateway.summary()?.requests).toBe(1);
  });

  it("caps the output of every request it sends", async () => {
    const { http, requests } = recordingHttp(401);
    const gateway = createLiveGateway(COMPLETE_ENV, http);

    await gateway.environment.provider
      .generate({ messages: [userMessage("hi")] })
      .catch(() => undefined);

    expect(JSON.parse(requests[0]?.body ?? "{}")).toMatchObject({
      max_tokens: MAX_LIVE_OUTPUT_TOKENS,
    });
  });
});
