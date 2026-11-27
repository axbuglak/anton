import { describe, expect, it } from "vitest";
import { ConfigError } from "./config-error.js";
import { loadConfig } from "./load-config.js";

const FAKE_SECRET = "fake-secret-value-do-not-leak";

function captureConfigError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected loadConfig to throw a ConfigError");
}

describe("loadConfig", () => {
  it("applies defaults for an empty environment", () => {
    const config = loadConfig({});

    expect(config.environment).toBe("development");
    expect(config.server).toEqual({ host: "127.0.0.1", port: 3000 });
    expect(config.logging.level).toBe("info");
    expect(config.gateway.timeoutMs).toBe(60_000);
    expect(config.gateway.apiKey).toBeUndefined();
  });

  it("binds to loopback by default", () => {
    expect(loadConfig({}).server.host).toBe("127.0.0.1");
  });

  it("reads provided values", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      ANTON_HOST: "0.0.0.0",
      ANTON_PORT: "8080",
      ANTON_LOG_LEVEL: "debug",
      MODEL_PROVIDER: "ibm-gateway",
      IBM_GATEWAY_BASE_URL: "https://gateway.example.test/",
      IBM_GATEWAY_API_KEY: FAKE_SECRET,
      IBM_GATEWAY_MODEL: "some-model",
      IBM_GATEWAY_TIMEOUT_MS: "5000",
    });

    expect(config.environment).toBe("production");
    expect(config.server).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(config.logging.level).toBe("debug");
    expect(config.gateway).toEqual({
      provider: "ibm-gateway",
      baseUrl: "https://gateway.example.test/",
      apiKey: FAKE_SECRET,
      model: "some-model",
      timeoutMs: 5000,
    });
  });

  it("treats blank placeholders from .env.example as unset", () => {
    const config = loadConfig({ ANTON_PORT: "", IBM_GATEWAY_API_KEY: "  ", MODEL_PROVIDER: "" });

    expect(config.server.port).toBe(3000);
    expect(config.gateway.apiKey).toBeUndefined();
    expect(config.gateway.provider).toBeUndefined();
  });

  it("returns a frozen config", () => {
    const config = loadConfig({});

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.server)).toBe(true);
    expect(Object.isFrozen(config.gateway)).toBe(true);
  });

  it.each(["abc", "12.5", "-1", "0", "70000"])("rejects ANTON_PORT=%s", (port) => {
    const error = captureConfigError({ ANTON_PORT: port });

    expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_PORT"]);
  });

  it("reports every invalid variable at once, by name", () => {
    const error = captureConfigError({
      ANTON_PORT: "abc",
      ANTON_LOG_LEVEL: "loud",
      IBM_GATEWAY_BASE_URL: "not a url",
    });

    expect(error.issues.map((issue) => issue.variable).sort()).toEqual([
      "ANTON_LOG_LEVEL",
      "ANTON_PORT",
      "IBM_GATEWAY_BASE_URL",
    ]);
    expect(error.message).toContain("ANTON_PORT");
  });

  it("never includes values in the error output", () => {
    const error = captureConfigError({
      ANTON_PORT: "abc",
      IBM_GATEWAY_API_KEY: FAKE_SECRET,
      IBM_GATEWAY_BASE_URL: FAKE_SECRET,
      IBM_GATEWAY_TIMEOUT_MS: FAKE_SECRET,
    });

    const output = `${error.message}\n${JSON.stringify(error.issues)}`;
    expect(output).not.toContain(FAKE_SECRET);
    expect(output).not.toContain("abc");
  });
});
