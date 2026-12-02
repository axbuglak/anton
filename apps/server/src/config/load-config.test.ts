import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "./config-error.js";
import { loadConfig } from "./load-config.js";
import { REPO_ROOT } from "./repo-root.js";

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
    expect(config.gateway).toEqual({ provider: undefined, timeoutMs: 60_000, maxRetries: 2 });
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
      IBM_GATEWAY_MAX_RETRIES: "4",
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
      maxRetries: 4,
    });
  });

  it("treats blank placeholders from .env.example as unset", () => {
    const config = loadConfig({ ANTON_PORT: "", IBM_GATEWAY_API_KEY: "  ", MODEL_PROVIDER: "" });

    expect(config.server.port).toBe(3000);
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

  describe("model gateway", () => {
    const completeGatewayEnv = {
      MODEL_PROVIDER: "ibm-gateway",
      IBM_GATEWAY_BASE_URL: "https://gateway.example.test/",
      IBM_GATEWAY_API_KEY: FAKE_SECRET,
      IBM_GATEWAY_MODEL: "some-model",
    };

    it("names every missing variable when a provider is selected, without echoing values", () => {
      const error = captureConfigError({
        MODEL_PROVIDER: "ibm-gateway",
        IBM_GATEWAY_MODEL: FAKE_SECRET,
      });

      expect(error.issues.map((issue) => issue.variable)).toEqual([
        "IBM_GATEWAY_BASE_URL",
        "IBM_GATEWAY_API_KEY",
      ]);
      expect(error.message).not.toContain(FAKE_SECRET);
    });

    it("does not require gateway settings when no provider is selected", () => {
      expect(() => loadConfig({ IBM_GATEWAY_MODEL: "some-model" })).not.toThrow();
    });

    it("rejects an unknown provider name", () => {
      const error = captureConfigError({ MODEL_PROVIDER: "other" });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["MODEL_PROVIDER"]);
    });

    it.each(["http://gateway.example.test/", `http://${FAKE_SECRET}.example.test/`])(
      "rejects plain http on a non-loopback host: %s",
      (baseUrl) => {
        const error = captureConfigError({ ...completeGatewayEnv, IBM_GATEWAY_BASE_URL: baseUrl });

        expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_BASE_URL"]);
        expect(error.message).not.toContain("example.test");
      },
    );

    it.each(["http://localhost:4000/", "http://127.0.0.1:4000/", "http://[::1]:4000/"])(
      "allows plain http on loopback: %s",
      (baseUrl) => {
        const config = loadConfig({ ...completeGatewayEnv, IBM_GATEWAY_BASE_URL: baseUrl });

        expect(config.gateway.provider).toBe("ibm-gateway");
      },
    );

    it.each(["ftp://gateway.example.test/", "not a url"])("rejects the URL %s", (baseUrl) => {
      const error = captureConfigError({ ...completeGatewayEnv, IBM_GATEWAY_BASE_URL: baseUrl });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_BASE_URL"]);
    });

    const CANARY = "canary-pw-5b2e";

    it.each([
      `https://user:${CANARY}@gateway.example.test/`,
      `https://${CANARY}@gateway.example.test/`,
      `https://gateway.example.test/?token=${CANARY}`,
      `https://gateway.example.test/#${CANARY}`,
      "https://gateway.example.test/v1",
      "https://gateway.example.test/v1/",
    ])("rejects a base URL with credentials, query, fragment or a /v1 suffix: %#", (baseUrl) => {
      const error = captureConfigError({ ...completeGatewayEnv, IBM_GATEWAY_BASE_URL: baseUrl });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_BASE_URL"]);
      expect(error.message).not.toContain(CANARY);
      expect(error.message).not.toContain("example.test");
    });

    it.each([`key-${CANARY}\nmore`, `key ${CANARY}`, `kéy-${CANARY}`])(
      "rejects an API key that is not printable ASCII without echoing it: %#",
      (apiKey) => {
        const error = captureConfigError({ ...completeGatewayEnv, IBM_GATEWAY_API_KEY: apiKey });

        expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_API_KEY"]);
        expect(error.message).not.toContain(CANARY);
      },
    );

    it.each(["abc", "0", "-5", "1.5", "600001"])("rejects IBM_GATEWAY_TIMEOUT_MS=%s", (value) => {
      const error = captureConfigError({ ...completeGatewayEnv, IBM_GATEWAY_TIMEOUT_MS: value });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_TIMEOUT_MS"]);
    });

    it.each(["abc", "6", "-1", "1.5"])("rejects IBM_GATEWAY_MAX_RETRIES=%s", (value) => {
      const error = captureConfigError({ ...completeGatewayEnv, IBM_GATEWAY_MAX_RETRIES: value });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_MAX_RETRIES"]);
    });

    it("allows retries to be switched off", () => {
      const config = loadConfig({ ...completeGatewayEnv, IBM_GATEWAY_MAX_RETRIES: "0" });

      expect(config.gateway.maxRetries).toBe(0);
    });
  });
});

describe("loadConfig database path", () => {
  const originalCwd = process.cwd();
  afterEach(() => {
    process.chdir(originalCwd);
  });

  it("finds the repository root", () => {
    expect(existsSync(join(REPO_ROOT, "pnpm-workspace.yaml"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "package.json"))).toBe(true);
  });

  it("defaults to storage/anton.sqlite inside the repository", () => {
    const { path } = loadConfig({}).database;

    expect(path).toBe(join(REPO_ROOT, "storage", "anton.sqlite"));
    expect(dirname(path)).toBe(resolve(REPO_ROOT, "storage"));
  });

  it("resolves a relative path against the repository root, not the working directory", () => {
    process.chdir(tmpdir());

    expect(loadConfig({ ANTON_DATABASE_PATH: "storage/other.sqlite" }).database.path).toBe(
      join(REPO_ROOT, "storage", "other.sqlite"),
    );
    expect(loadConfig({}).database.path).toBe(join(REPO_ROOT, "storage", "anton.sqlite"));
  });

  it("passes absolute paths and :memory: through", () => {
    const absolute = join(tmpdir(), "anton-test.sqlite");

    expect(loadConfig({ ANTON_DATABASE_PATH: absolute }).database.path).toBe(absolute);
    expect(loadConfig({ ANTON_DATABASE_PATH: ":memory:" }).database.path).toBe(":memory:");
  });

  // Like every variable, a blank value means "not set" (.env.example ships it blank).
  it("treats a blank value as the default", () => {
    expect(loadConfig({ ANTON_DATABASE_PATH: "  " }).database.path).toBe(
      join(REPO_ROOT, "storage", "anton.sqlite"),
    );
  });

  it("rejects an invalid path naming only the variable, never the value", () => {
    const error = captureConfigError({ ANTON_DATABASE_PATH: `${FAKE_SECRET}\0` });

    expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_DATABASE_PATH"]);
    expect(`${error.message}${JSON.stringify(error.issues)}`).not.toContain(FAKE_SECRET);
  });

  it("is part of the frozen config", () => {
    expect(Object.isFrozen(loadConfig({}).database)).toBe(true);
  });
});
