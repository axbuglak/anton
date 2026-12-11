import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AGENT_LIMIT_RANGES, RETRIEVED_BUDGET_FRACTION } from "@anton/agent-runtime";
import { generateVapidKeyPair } from "@anton/jobs";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_CONTEXT_CONFIG,
  MAX_CONFIGURED_TOOL_RESULT_CHARS,
  MIN_CONTEXT_BUDGET_TOKENS,
  RETRIEVAL_BUDGET_SHARE_RANGE,
} from "./app-config.js";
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
      ANTON_HOST: "localhost",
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
    expect(config.server).toEqual({ host: "localhost", port: 8080 });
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

  describe("loopback guard", () => {
    it.each(["127.0.0.1", "::1", "localhost"])("accepts ANTON_HOST=%s", (host) => {
      expect(loadConfig({ ANTON_HOST: host }).server.host).toBe(host);
    });

    it.each(["0.0.0.0", "::ffff:c0a8:114", "192.168.1.20", `${FAKE_SECRET}.example.test`])(
      "rejects a non-loopback ANTON_HOST without auth, and never echoes it: %s",
      (host) => {
        const error = captureConfigError({ ANTON_HOST: host });

        expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_HOST"]);
        const output = `${error.message}\n${JSON.stringify(error.issues)}`;
        expect(output).not.toContain(host);
      },
    );
  });

  describe("ANTON_ALLOWED_ORIGINS", () => {
    it("defaults to the Vite dev server in development", () => {
      expect(loadConfig({}).allowedOrigins).toEqual([
        "http://localhost:5173",
        "http://127.0.0.1:5173",
      ]);
    });

    it("defaults to no origins in production and test", () => {
      expect(loadConfig({ NODE_ENV: "production" }).allowedOrigins).toEqual([]);
      expect(loadConfig({ NODE_ENV: "test" }).allowedOrigins).toEqual([]);
    });

    it("reads a trimmed comma-separated list, replacing the default", () => {
      const config = loadConfig({
        ANTON_ALLOWED_ORIGINS: " https://anton.example.test , http://localhost:8080,",
      });

      expect(config.allowedOrigins).toEqual([
        "https://anton.example.test",
        "http://localhost:8080",
      ]);
    });

    it("accepts an explicit empty list", () => {
      expect(loadConfig({ ANTON_ALLOWED_ORIGINS: "," }).allowedOrigins).toEqual([]);
    });

    it.each([
      "http://localhost:5173/",
      "http://localhost:5173/path",
      "ftp://localhost",
      "localhost:5173",
      "*",
      "http://LOCALHOST:5173",
      `http://${FAKE_SECRET}.example.test/x`,
    ])("rejects %s without echoing it", (origin) => {
      const error = captureConfigError({ ANTON_ALLOWED_ORIGINS: origin });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_ALLOWED_ORIGINS"]);
      expect(`${error.message}${JSON.stringify(error.issues)}`).not.toContain(FAKE_SECRET);
    });

    it.each(["http://*.example.test", "https://a.*.test:8443", "http://*"])(
      "rejects a wildcard host: %s",
      (origin) => {
        const error = captureConfigError({ ANTON_ALLOWED_ORIGINS: origin });

        expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_ALLOWED_ORIGINS"]);
      },
    );

    it("drops duplicate entries, keeping the first order", () => {
      const config = loadConfig({
        ANTON_ALLOWED_ORIGINS: "http://a.test,http://b.test,http://a.test",
      });

      expect(config.allowedOrigins).toEqual(["http://a.test", "http://b.test"]);
    });

    it("accepts 16 distinct origins and rejects 17 without echoing them", () => {
      const origins = (count: number): string =>
        Array.from({ length: count }, (_, index) => `http://host${String(index)}.test`).join(",");

      expect(loadConfig({ ANTON_ALLOWED_ORIGINS: origins(16) }).allowedOrigins).toHaveLength(16);

      const error = captureConfigError({ ANTON_ALLOWED_ORIGINS: origins(17) });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_ALLOWED_ORIGINS"]);
      expect(`${error.message}${JSON.stringify(error.issues)}`).not.toContain("host0.test");
    });

    it("counts the cap after removing duplicates", () => {
      const repeated = Array.from({ length: 20 }, () => "http://a.test").join(",");

      expect(loadConfig({ ANTON_ALLOWED_ORIGINS: repeated }).allowedOrigins).toEqual([
        "http://a.test",
      ]);
    });

    it("freezes the list", () => {
      expect(
        Object.isFrozen(loadConfig({ ANTON_ALLOWED_ORIGINS: "http://a.test" }).allowedOrigins),
      ).toBe(true);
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

    it("accepts a model id of 200 characters and rejects 201, without echoing it", () => {
      const accepted = loadConfig({ ...completeGatewayEnv, IBM_GATEWAY_MODEL: "m".repeat(200) });
      expect(accepted.gateway.provider).toBe("ibm-gateway");

      const error = captureConfigError({
        ...completeGatewayEnv,
        IBM_GATEWAY_MODEL: "m".repeat(201),
      });

      expect(error.issues.map((issue) => issue.variable)).toEqual(["IBM_GATEWAY_MODEL"]);
      expect(error.message).not.toContain("m".repeat(201));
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

describe("loadConfig agent limits", () => {
  const CASES = [
    { variable: "ANTON_AGENT_MAX_TOOL_ROUNDS", key: "maxToolRounds", min: 1, max: 32, fallback: 8 },
    {
      variable: "ANTON_AGENT_MAX_TOOL_EXECUTIONS",
      key: "maxToolExecutions",
      min: 1,
      max: 128,
      fallback: 16,
    },
    {
      variable: "ANTON_AGENT_MAX_WALL_CLOCK_MS",
      key: "maxWallClockMs",
      min: 1000,
      max: 600_000,
      fallback: 300_000,
    },
    {
      variable: "ANTON_AGENT_MAX_TRANSIENT_RETRIES",
      key: "maxTransientRetries",
      min: 0,
      max: 3,
      fallback: 0,
    },
    {
      variable: "ANTON_TOOL_MAX_RESULT_CHARS",
      key: "maxToolResultChars",
      min: 1,
      max: MAX_CONFIGURED_TOOL_RESULT_CHARS,
      fallback: 20_000,
    },
    {
      variable: "ANTON_RUN_RESULT_BUDGET_CHARS",
      key: "runResultBudgetChars",
      min: 1,
      max: 2_000_000,
      fallback: 200_000,
    },
    {
      variable: "ANTON_TOOLS_MAX_OFFERED",
      key: "maxOfferedTools",
      min: 1,
      max: 64,
      fallback: 12,
    },
  ] as const;

  it("uses the documented defaults for an empty environment", () => {
    expect(loadConfig({}).agent).toEqual({
      maxToolRounds: 8,
      maxToolExecutions: 16,
      maxWallClockMs: 300_000,
      maxTransientRetries: 0,
      maxToolResultChars: 20_000,
      runResultBudgetChars: 200_000,
      maxOfferedTools: 12,
    });
  });

  it("freezes the agent section", () => {
    expect(Object.isFrozen(loadConfig({}).agent)).toBe(true);
  });

  it("keeps the defaults inside the agent-runtime limit ranges", () => {
    for (const range of Object.keys(AGENT_LIMIT_RANGES) as (keyof typeof AGENT_LIMIT_RANGES)[]) {
      const { min, max } = AGENT_LIMIT_RANGES[range];
      expect(DEFAULT_AGENT_CONFIG[range]).toBeGreaterThanOrEqual(min);
      expect(DEFAULT_AGENT_CONFIG[range]).toBeLessThanOrEqual(max);
    }
  });

  describe.each(CASES)("$variable", ({ variable, key, min, max, fallback }) => {
    it("accepts both ends of the range", () => {
      expect(loadConfig({ [variable]: String(min) }).agent[key]).toBe(min);
      expect(loadConfig({ [variable]: String(max) }).agent[key]).toBe(max);
    });

    it("rejects values just outside the range", () => {
      for (const value of [String(min - 1), String(max + 1)]) {
        expect(captureConfigError({ [variable]: value }).issues[0]?.variable).toBe(variable);
      }
    });

    it("rejects non-numeric values without echoing them", () => {
      const error = captureConfigError({ [variable]: "lots-of-secret" });

      expect(error.issues.map((issue) => issue.variable)).toEqual([variable]);
      expect(`${error.message}${JSON.stringify(error.issues)}`).not.toContain("lots-of-secret");
    });

    it("rejects decimals", () => {
      expect(captureConfigError({ [variable]: "1.5" }).issues[0]?.variable).toBe(variable);
    });

    it("treats an empty value as the default", () => {
      expect(loadConfig({ [variable]: "" }).agent[key]).toBe(fallback);
      expect(loadConfig({ [variable]: "   " }).agent[key]).toBe(fallback);
    });
  });
});

describe("loadConfig context settings", () => {
  const BUDGET = "ANTON_CONTEXT_BUDGET_TOKENS";
  const LITERALS = "ANTON_REDACTION_LITERALS";
  const SECRET_ONE = "literal-secret-0001";
  const SECRET_TWO = "literal-secret-0002";

  it("uses the documented defaults for an empty environment", () => {
    expect(loadConfig({}).context).toEqual({ budgetTokens: 60_000, redactionLiterals: [] });
    expect(DEFAULT_CONTEXT_CONFIG).toEqual({ budgetTokens: 60_000, redactionLiterals: [] });
  });

  it("freezes the section and the literal list", () => {
    const { context } = loadConfig({ [LITERALS]: SECRET_ONE });

    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.redactionLiterals)).toBe(true);
  });

  describe(BUDGET, () => {
    it("accepts both ends of the range", () => {
      expect(loadConfig({ [BUDGET]: String(MIN_CONTEXT_BUDGET_TOKENS) }).context.budgetTokens).toBe(
        MIN_CONTEXT_BUDGET_TOKENS,
      );
      expect(loadConfig({ [BUDGET]: "500000" }).context.budgetTokens).toBe(500_000);
    });

    it("rejects values just outside the range", () => {
      const justBelowMinimum = String(MIN_CONTEXT_BUDGET_TOKENS - 1);
      for (const value of [justBelowMinimum, "20000", "500001", "0"]) {
        expect(captureConfigError({ [BUDGET]: value }).issues[0]?.variable).toBe(BUDGET);
      }
    });

    it("rejects non-numeric values and decimals without echoing them", () => {
      const error = captureConfigError({ [BUDGET]: "lots-of-secret" });

      expect(error.issues.map((issue) => issue.variable)).toEqual([BUDGET]);
      expect(`${error.message}${JSON.stringify(error.issues)}`).not.toContain("lots-of-secret");
      expect(captureConfigError({ [BUDGET]: "30000.5" }).issues[0]?.variable).toBe(BUDGET);
    });

    it("treats a blank value as the default", () => {
      expect(loadConfig({ [BUDGET]: "" }).context.budgetTokens).toBe(60_000);
      expect(loadConfig({ [BUDGET]: "  " }).context.budgetTokens).toBe(60_000);
    });
  });

  describe(LITERALS, () => {
    it("is none when blank or unset", () => {
      expect(loadConfig({ [LITERALS]: "" }).context.redactionLiterals).toEqual([]);
      expect(loadConfig({ [LITERALS]: "  " }).context.redactionLiterals).toEqual([]);
    });

    it("splits on commas, trims, ignores empty entries and removes duplicates", () => {
      const config = loadConfig({
        [LITERALS]: ` ${SECRET_ONE} ,, ${SECRET_TWO},${SECRET_ONE}, `,
      });

      expect(config.context.redactionLiterals).toEqual([SECRET_ONE, SECRET_TWO]);
    });

    it("accepts entries of exactly 10 and 200 characters", () => {
      const shortest = "a".repeat(10);
      const longest = "b".repeat(200);

      expect(
        loadConfig({ [LITERALS]: `${shortest},${longest}` }).context.redactionLiterals,
      ).toEqual([shortest, longest]);
    });

    it("refuses an entry of 9 or 201 characters without echoing any entry", () => {
      for (const entry of ["s".repeat(9), "s".repeat(201)]) {
        const error = captureConfigError({ [LITERALS]: `${SECRET_ONE},${entry}` });

        expect(error.issues.map((issue) => issue.variable)).toEqual([LITERALS]);
        const text = `${error.message}${JSON.stringify(error.issues)}`;
        expect(text).not.toContain(entry);
        expect(text).not.toContain(SECRET_ONE);
      }
    });

    it("refuses an entry that sits inside a redaction marker, with a fixed message", () => {
      // Padded to the minimum length: only the marker overlap can be the reason.
      const insideMarkers = [
        "[REDACTED: content too large to scan]",
        "REDACTED: content",
        "content too large to scan]",
        "[REDACTED]",
        "nt too large to",
      ];
      for (const entry of insideMarkers) {
        const error = captureConfigError({ [LITERALS]: `${SECRET_ONE},${entry}` });

        expect(error.issues.map((issue) => issue.variable)).toEqual([LITERALS]);
        expect(error.issues[0]?.problem).toBe("no value may be part of a redaction marker");
        const text = `${error.message}${JSON.stringify(error.issues)}`;
        expect(text).not.toContain(entry);
        expect(text).not.toContain(SECRET_ONE);
      }
    });

    it("accepts an entry that only resembles a marker", () => {
      const resembling = "[REDACTED: by me]";

      expect(loadConfig({ [LITERALS]: resembling }).context.redactionLiterals).toEqual([
        resembling,
      ]);
    });

    it("accepts 50 entries and refuses 51", () => {
      const entries = (count: number): string =>
        Array.from(
          { length: count },
          (_, index) => `literal-secret-${String(index).padStart(4, "0")}`,
        ).join(",");

      expect(loadConfig({ [LITERALS]: entries(50) }).context.redactionLiterals).toHaveLength(50);
      const error = captureConfigError({ [LITERALS]: entries(51) });
      expect(error.issues.map((issue) => issue.variable)).toEqual([LITERALS]);
      expect(error.message).not.toContain("literal-secret-0000");
    });
  });

  describe("Retrieval", () => {
    it("defaults to unset (decided per run), a 15 percent share and 5 items", () => {
      const config = loadConfig({}).retrieval;
      expect(config).toEqual({ enabled: undefined, budgetSharePercent: 15, maxItems: 5 });
      expect(Object.isFrozen(config)).toBe(true);
    });

    it("parses the switch like every other switch, and a blank value counts as unset", () => {
      expect(loadConfig({ ANTON_RETRIEVAL_ENABLED: "false" }).retrieval.enabled).toBe(false);
      expect(loadConfig({ ANTON_RETRIEVAL_ENABLED: " TRUE " }).retrieval.enabled).toBe(true);
      expect(loadConfig({ ANTON_RETRIEVAL_ENABLED: "" }).retrieval.enabled).toBeUndefined();
      expect(loadConfig({ ANTON_RETRIEVAL_ENABLED: "  " }).retrieval.enabled).toBeUndefined();
      expect(captureConfigError({ ANTON_RETRIEVAL_ENABLED: "maybe" }).message).not.toContain(
        "maybe",
      );
    });

    it.each([
      ["ANTON_RETRIEVAL_BUDGET_SHARE_PERCENT", "1", "25", "0", "26"],
      ["ANTON_RETRIEVAL_MAX_ITEMS", "1", "10", "0", "11"],
    ])("bounds %s", (variable, low, high, below, above) => {
      expect(() => loadConfig({ [variable]: low })).not.toThrow();
      expect(() => loadConfig({ [variable]: high })).not.toThrow();
      for (const bad of [below, above, "1.5", "-1", "abc"]) {
        expect(
          captureConfigError({ [variable]: bad }).issues.map((issue) => issue.variable),
        ).toEqual([variable]);
      }
    });

    it("keeps the share ceiling at or below the builder's ceiling", () => {
      expect(RETRIEVAL_BUDGET_SHARE_RANGE.max / 100).toBeLessThanOrEqual(RETRIEVED_BUDGET_FRACTION);
    });
  });

  describe("Memory records", () => {
    it("keeps memory.remember off and the sensitive defaults on", () => {
      const config = loadConfig({}).memory;
      expect(config.rememberEnabled).toBe(false);
      expect(config.deniedTopics).toEqual([
        "health",
        "finance",
        "credentials",
        "government_id",
        "legal",
        "other_sensitive",
      ]);
      expect(Object.isFrozen(config.deniedTopics)).toBe(true);
    });

    it("parses the switch and the topic list, and refuses unknown names without echoing them", () => {
      const config = loadConfig({
        MEMORY_REMEMBER_ENABLED: "true",
        MEMORY_DENIED_CATEGORIES: " Health, finance ,health",
      }).memory;
      expect(config.rememberEnabled).toBe(true);
      expect(config.deniedTopics).toEqual(["health", "finance"]);
      const error = captureConfigError({ MEMORY_DENIED_CATEGORIES: "health,secretword" });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["MEMORY_DENIED_CATEGORIES"]);
      expect(error.message).not.toContain("secretword");
      expect(captureConfigError({ MEMORY_REMEMBER_ENABLED: "maybe" }).message).not.toContain(
        "maybe",
      );
    });
  });

  describe("Obsidian vault", () => {
    it("is disabled when no vault path is set", () => {
      const config = loadConfig({});
      expect(config.obsidian.vaultPath).toBeUndefined();
      expect(config.obsidian.excludedFolders).toEqual([]);
    });

    it("treats a blank placeholder as unset", () => {
      expect(loadConfig({ OBSIDIAN_VAULT_PATH: "  ", OBSIDIAN_EXCLUDE: "" }).obsidian).toEqual({
        vaultPath: undefined,
        excludedFolders: [],
        watch: true,
        writeEnabled: false,
        writableFolders: [],
      });
    });

    it("watches by default and can be switched off with OBSIDIAN_WATCH", () => {
      expect(loadConfig({ OBSIDIAN_VAULT_PATH: "/tmp/v" }).obsidian.watch).toBe(true);
      expect(loadConfig({ OBSIDIAN_WATCH: "false" }).obsidian.watch).toBe(false);
      for (const [raw, expected] of [
        ["TRUE", true],
        ["1", true],
        ["0", false],
        [" False ", false],
        ["", true],
      ] as const) {
        expect(loadConfig({ OBSIDIAN_WATCH: raw }).obsidian.watch).toBe(expected);
      }
      const error = captureConfigError({ OBSIDIAN_WATCH: "maybe" });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["OBSIDIAN_WATCH"]);
      expect(error.message).not.toContain("maybe");
    });

    it("keeps writes off by default and validates the writable folders", () => {
      const off = loadConfig({ OBSIDIAN_VAULT_PATH: "/tmp/v" }).obsidian;
      expect(off.writeEnabled).toBe(false);
      expect(off.writableFolders).toEqual([]);
      const on = loadConfig({
        OBSIDIAN_VAULT_PATH: "/tmp/v",
        OBSIDIAN_WRITE_ENABLED: "true",
        OBSIDIAN_WRITABLE_FOLDERS: " Anton/Inbox, Anton/Inbox ,Anton/Ideas",
      }).obsidian;
      expect(on.writeEnabled).toBe(true);
      expect(on.writableFolders).toEqual(["Anton/Inbox", "Anton/Ideas"]);
      expect(Object.isFrozen(on.writableFolders)).toBe(true);
    });

    it.each([
      "Notes",
      "anton/Inbox",
      "Anton2",
      "../Anton",
      "/Anton",
      "Anton/.obsidian",
      "Anton/../x",
    ])("rejects the writable folder %s without echoing it", (entry) => {
      const error = captureConfigError({
        OBSIDIAN_VAULT_PATH: "/tmp/v",
        OBSIDIAN_WRITABLE_FOLDERS: `Anton/Good,${entry}`,
      });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["OBSIDIAN_WRITABLE_FOLDERS"]);
      expect(error.message).not.toContain(entry === "Notes" ? "Notes," : entry);
    });

    it("rejects a malformed write switch", () => {
      const error = captureConfigError({ OBSIDIAN_WRITE_ENABLED: "yes" });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["OBSIDIAN_WRITE_ENABLED"]);
    });

    it("reads the vault path and a trimmed, de-duplicated exclusion list", () => {
      const config = loadConfig({
        OBSIDIAN_VAULT_PATH: "/tmp/anton-test-vault",
        OBSIDIAN_EXCLUDE: " Finance, Health/Private ,Finance,",
      });
      expect(config.obsidian.vaultPath).toBe("/tmp/anton-test-vault");
      expect(config.obsidian.excludedFolders).toEqual(["Finance", "Health/Private"]);
      expect(Object.isFrozen(config.obsidian)).toBe(true);
    });

    it("rejects a relative vault path without echoing it", () => {
      const error = captureConfigError({ OBSIDIAN_VAULT_PATH: "relative/FAKE-PRIVATE-DIR" });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["OBSIDIAN_VAULT_PATH"]);
      expect(error.message).not.toContain("FAKE-PRIVATE-DIR");
    });

    it.each(["../Outside", "/abs/folder", "Notes\\..\\x", "a/../b"])(
      "rejects the exclusion %s without echoing it",
      (entry) => {
        const error = captureConfigError({
          OBSIDIAN_VAULT_PATH: "/tmp/v",
          OBSIDIAN_EXCLUDE: `Good,${entry}`,
        });
        expect(error.issues.map((issue) => issue.variable)).toEqual(["OBSIDIAN_EXCLUDE"]);
        expect(error.message).not.toContain(entry);
        expect(error.message).not.toContain("Good");
      },
    );
  });
});

describe("loadConfig policy file", () => {
  it("is unset by default", () => {
    expect(loadConfig({}).policyFile).toBeUndefined();
    expect(loadConfig({ ANTON_POLICY_FILE: "  " }).policyFile).toBeUndefined();
  });

  it("takes an absolute path", () => {
    expect(loadConfig({ ANTON_POLICY_FILE: "/etc/anton/policy.json" }).policyFile).toBe(
      "/etc/anton/policy.json",
    );
  });

  it("refuses a relative path without echoing it", () => {
    const error = captureConfigError({ ANTON_POLICY_FILE: "policy-SECRET.json" });

    expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_POLICY_FILE"]);
    expect(error.message).not.toContain("policy-SECRET");
  });
});

describe("loadConfig disk thresholds (P10-03)", () => {
  it("defaults, accepts 0 (off) and the bounds", () => {
    expect(loadConfig({}).disk).toEqual({ warnDbMb: 1024, warnWalMb: 256, warnFreePercent: 10 });
    expect(
      loadConfig({
        ANTON_DISK_WARN_DB_MB: "0",
        ANTON_DISK_WARN_WAL_MB: "5",
        ANTON_DISK_WARN_FREE_PERCENT: "90",
      }).disk,
    ).toEqual({ warnDbMb: 0, warnWalMb: 5, warnFreePercent: 90 });
  });

  it("refuses a percent over 90 or a non-number, without echoing it", () => {
    for (const [name, value] of [
      ["ANTON_DISK_WARN_FREE_PERCENT", "91"],
      ["ANTON_DISK_WARN_DB_MB", "-1"],
      ["ANTON_DISK_WARN_WAL_MB", "big-SECRET"],
    ] as const) {
      const error = captureConfigError({ [name]: value });
      expect(error.issues.map((issue) => issue.variable)).toEqual([name]);
      expect(error.message).not.toContain("SECRET");
    }
  });
});

describe("loadConfig audit retention", () => {
  it("defaults to 365 days, accepts 0 (keep forever) and the bounds", () => {
    expect(loadConfig({}).audit.retentionDays).toBe(365);
    expect(loadConfig({ ANTON_AUDIT_RETENTION_DAYS: "0" }).audit.retentionDays).toBe(0);
    expect(loadConfig({ ANTON_AUDIT_RETENTION_DAYS: "3650" }).audit.retentionDays).toBe(3650);
  });

  it("refuses values outside the bounds or not whole numbers, without echoing them", () => {
    for (const value of ["3651", "-1", "1.5", "abc-SECRET"]) {
      const error = captureConfigError({ ANTON_AUDIT_RETENTION_DAYS: value });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_AUDIT_RETENTION_DAYS"]);
      expect(error.message).not.toContain("SECRET");
    }
  });

  describe("ANTON_AUTH_MODE (ADR-0042)", () => {
    const REMOTE = { ANTON_HOST: "0.0.0.0", ANTON_AUTH_MODE: "required" };

    it("defaults to localhost-dev on loopback", () => {
      const config = loadConfig({});
      expect(config.auth).toEqual({
        mode: "localhost-dev",
        remote: false,
        cookieSecure: false,
        trustOriginHosts: false,
      });
    });

    it("refuses a non-loopback bind with localhost-dev", () => {
      const error = captureConfigError({
        ANTON_HOST: "0.0.0.0",
        ANTON_AUTH_MODE: "localhost-dev",
        ANTON_ALLOWED_ORIGINS: "https://anton.example.test",
      });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_HOST"]);
    });

    it("refuses required on a non-loopback bind without an explicit origin list", () => {
      const error = captureConfigError(REMOTE);
      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_ALLOWED_ORIGINS"]);
    });

    it("does not count the development default origins as an explicit list", () => {
      const error = captureConfigError({ ...REMOTE, NODE_ENV: "development" });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_ALLOWED_ORIGINS"]);
    });

    it("allows required on a non-loopback bind with an exact origin list", () => {
      const config = loadConfig({ ...REMOTE, ANTON_ALLOWED_ORIGINS: "https://anton.example.test" });
      expect(config.auth).toEqual({
        mode: "required",
        remote: true,
        cookieSecure: true,
        trustOriginHosts: true,
      });
    });

    it("refuses a wildcard origin", () => {
      const error = captureConfigError({
        ...REMOTE,
        ANTON_ALLOWED_ORIGINS: "https://*.example.test",
      });
      expect(error.issues.map((issue) => issue.variable)).toContain("ANTON_ALLOWED_ORIGINS");
    });

    it("ANTON_COOKIE_SECURE=true on loopback behind a TLS proxy trusts the explicit origins", () => {
      const auth = loadConfig({
        ANTON_AUTH_MODE: "required",
        ANTON_COOKIE_SECURE: "true",
        ANTON_ALLOWED_ORIGINS: "https://anton.tail.test",
      }).auth;
      expect(auth).toMatchObject({ remote: false, cookieSecure: true, trustOriginHosts: true });
    });

    it("refuses a cleartext non-loopback origin unless the cookie flag is explicitly false", () => {
      const env = {
        ANTON_AUTH_MODE: "required",
        ANTON_ALLOWED_ORIGINS: "http://anton.tail.test",
      };
      expect(captureConfigError(env).issues.map((i) => i.variable)).toEqual([
        "ANTON_ALLOWED_ORIGINS",
      ]);
      expect(loadConfig({ ...env, ANTON_COOKIE_SECURE: "false" }).auth.cookieSecure).toBe(false);
      expect(() =>
        loadConfig({ ...env, ANTON_ALLOWED_ORIGINS: "http://localhost:5173" }),
      ).not.toThrow();
    });

    it("refuses a bad ANTON_COOKIE_SECURE value", () => {
      expect(
        captureConfigError({ ANTON_COOKIE_SECURE: "maybe" }).issues.map((i) => i.variable),
      ).toEqual(["ANTON_COOKIE_SECURE"]);
    });

    it("refuses an unknown mode without echoing it", () => {
      const error = captureConfigError({ ANTON_AUTH_MODE: `${FAKE_SECRET}-mode` });
      expect(error.issues.map((issue) => issue.variable)).toEqual(["ANTON_AUTH_MODE"]);
      expect(`${error.message}${JSON.stringify(error.issues)}`).not.toContain(FAKE_SECRET);
    });

    it("keeps required on loopback as a local, non-secure-cookie server", () => {
      expect(loadConfig({ ANTON_AUTH_MODE: "required" }).auth).toEqual({
        mode: "required",
        remote: false,
        cookieSecure: false,
        trustOriginHosts: false,
      });
    });
  });
});

describe("loadConfig notifications (ADR-0054)", () => {
  it("defaults: no quiet hours, UTC, 10 per window, 90 days", () => {
    expect(loadConfig({}).notifications).toEqual({
      quietHours: undefined,
      timeZone: "UTC",
      rateLimitMax: 10,
      retentionDays: 90,
    });
  });

  it("accepts quiet hours with a zone and the numeric bounds", () => {
    const config = loadConfig({
      ANTON_NOTIFY_QUIET_HOURS: "22:00-07:00",
      ANTON_NOTIFY_TIME_ZONE: "Europe/Berlin",
      ANTON_NOTIFY_RATE_LIMIT_MAX: "1000",
      ANTON_NOTIFY_RETENTION_DAYS: "0",
    });
    expect(config.notifications).toEqual({
      quietHours: "22:00-07:00",
      timeZone: "Europe/Berlin",
      rateLimitMax: 1000,
      retentionDays: 0,
    });
  });

  it("refuses bad values without echoing them", () => {
    for (const env of [
      { ANTON_NOTIFY_QUIET_HOURS: "late-SECRET" },
      { ANTON_NOTIFY_QUIET_HOURS: "07:00-07:00" },
      { ANTON_NOTIFY_TIME_ZONE: "Mars/SECRET" },
      { ANTON_NOTIFY_RATE_LIMIT_MAX: "0" },
      { ANTON_NOTIFY_RATE_LIMIT_MAX: "1001" },
      { ANTON_NOTIFY_RETENTION_DAYS: "3651" },
    ]) {
      const error = captureConfigError(env);
      expect(error.issues).toHaveLength(1);
      expect(error.message).not.toContain("SECRET");
    }
  });

  describe("web push (P9-03)", () => {
    const keys = generateVapidKeyPair();
    const vapid = {
      ANTON_PUSH_VAPID_PUBLIC_KEY: keys.publicKey,
      ANTON_PUSH_VAPID_PRIVATE_KEY: keys.privateKey,
      ANTON_PUSH_VAPID_SUBJECT: "mailto:me@example.invalid",
    };

    it("is off by default and has the browser vendors' allowlist", () => {
      const config = loadConfig({});
      expect(config.push.vapid).toBeUndefined();
      expect(config.push.endpointAllowlist).toContain("fcm.googleapis.com");
    });

    it("is on with all three values, and an allowlist replaces the default", () => {
      const config = loadConfig({
        ...vapid,
        ANTON_PUSH_ENDPOINT_ALLOWLIST: "Push.Example.com, *.example.org",
      });
      expect(config.push.vapid?.publicKey).toBe(keys.publicKey);
      expect(config.push.endpointAllowlist).toEqual(["push.example.com", "*.example.org"]);
    });

    it("needs all three and a matching pair, without echoing the private key", () => {
      const partial = captureConfigError({ ANTON_PUSH_VAPID_PUBLIC_KEY: keys.publicKey });
      expect(partial.issues.map((issue) => issue.variable)).toContain(
        "ANTON_PUSH_VAPID_PUBLIC_KEY",
      );
      const other = generateVapidKeyPair();
      const mismatch = captureConfigError({
        ...vapid,
        ANTON_PUSH_VAPID_PRIVATE_KEY: other.privateKey,
      });
      expect(JSON.stringify(mismatch.issues)).not.toContain(other.privateKey);
      const badSubject = captureConfigError({ ...vapid, ANTON_PUSH_VAPID_SUBJECT: "ftp://x" });
      expect(badSubject.issues.map((issue) => issue.variable)).toContain(
        "ANTON_PUSH_VAPID_SUBJECT",
      );
    });

    it("every generated pair passes config validation (1000 pairs)", () => {
      for (let n = 0; n < 1000; n += 1) {
        const pair = generateVapidKeyPair();
        const config = loadConfig({
          ANTON_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
          ANTON_PUSH_VAPID_PRIVATE_KEY: pair.privateKey,
          ANTON_PUSH_VAPID_SUBJECT: "mailto:me@example.invalid",
        });
        expect(config.push.vapid?.privateKey).toBe(pair.privateKey);
      }
    });

    it("refuses a bad allowlist entry", () => {
      for (const bad of ["*", "10.0.0.1", "http://a.example", "a b"]) {
        expect(() => loadConfig({ ANTON_PUSH_ENDPOINT_ALLOWLIST: bad })).toThrow();
      }
    });
  });
});

describe("loadConfig telegram (ADR-0057)", () => {
  const TOKEN = "123456789:AAExampleTokenValueForTestsOnly_0123456789";

  it("is off by default and when any of the three values is missing or blank", () => {
    expect(loadConfig({}).telegram).toBeUndefined();
    expect(loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN }).telegram).toBeUndefined();
    expect(
      loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: "4242" }).telegram,
    ).toBeUndefined();
    expect(
      loadConfig({
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_ALLOWED_USER_IDS: "4242",
        TELEGRAM_ALLOWED_CHAT_IDS: "4242",
      }).telegram,
    ).toBeUndefined();
  });

  it("is on with a token and both numeric allowlists", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_ALLOWED_USER_IDS: "4242, 99",
      TELEGRAM_ALLOWED_CHAT_IDS: "4242",
    });
    expect(config.telegram).toEqual({
      botToken: TOKEN,
      allowedUserIds: [4242, 99],
      allowedChatIds: [4242],
    });
  });

  it("refuses a malformed token or a non-numeric or negative id without echoing the value", () => {
    for (const env of [
      { TELEGRAM_BOT_TOKEN: "secret-not-a-token-shape" },
      { TELEGRAM_ALLOWED_USER_IDS: "alice" },
      { TELEGRAM_ALLOWED_USER_IDS: "-100123" },
      { TELEGRAM_ALLOWED_CHAT_IDS: "12abc" },
      { TELEGRAM_ALLOWED_CHAT_IDS: "0" },
    ]) {
      let message = "";
      try {
        loadConfig(env);
      } catch (error) {
        message = error instanceof Error ? error.message : "";
      }
      expect(message, JSON.stringify(env)).toContain("TELEGRAM_");
      for (const value of Object.values(env)) expect(message).not.toContain(value);
    }
  });
});
