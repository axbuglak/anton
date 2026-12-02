import type { LiveProviderEnvironment } from "../../../testing/scenarios.js";
import { findBaseUrlProblem, isValidApiKey } from "../config.js";
import type { IbmGatewayConfig } from "../config.js";
import { createFetchHttpClient } from "../fetch-http-client.js";
import type { HttpClient } from "../http-client.js";
import { IbmGatewayProvider } from "../ibm-gateway-provider.js";
import { BudgetedProvider } from "./budgeted-provider.js";
import type { BudgetSummary } from "./budgeted-provider.js";

export const LIVE_ENV_NAMES = {
  baseUrl: "IBM_GATEWAY_BASE_URL",
  apiKey: "IBM_GATEWAY_API_KEY",
  model: "IBM_GATEWAY_MODEL",
  timeoutMs: "IBM_GATEWAY_TIMEOUT_MS",
} as const;

/** A live request that takes longer than this is a hang, not a slow answer. */
export const MAX_LIVE_TIMEOUT_MS = 60_000;
const DEFAULT_LIVE_TIMEOUT_MS = 30_000;
/** The idle limit alone lets a keep-alive-only stream linger, so a live stream gets a total cap. */
export const LIVE_MAX_STREAM_DURATION_MS = 60_000;

/** Every retry would be a second billed request, so a live run never retries. */
const NO_RETRY = { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryAfterMs: 0 } as const;

export type EnvironmentVariables = Readonly<Record<string, string | undefined>>;

/** Names the variables that are missing or unusable. It never quotes a value, the key least of all. */
export class LiveGatewayConfigError extends Error {
  constructor(
    readonly missing: readonly string[],
    readonly invalid: readonly string[],
  ) {
    super(describeProblems(missing, invalid));
    this.name = "LiveGatewayConfigError";
  }
}

function describeProblems(missing: readonly string[], invalid: readonly string[]): string {
  const parts = [
    ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
    ...(invalid.length > 0 ? [`invalid: ${invalid.join(", ")}`] : []),
  ];
  return `ANTON_LIVE_TESTS=1 needs the gateway settings in the environment (${parts.join("; ")})`;
}

function valueOf(env: EnvironmentVariables, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function parseTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return DEFAULT_LIVE_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, MAX_LIVE_TIMEOUT_MS) : undefined;
}

/**
 * Reads the gateway settings from the given variables only, never from a file. URL, key and model
 * are all required, so a live run can never reach a host the user did not name.
 *
 * @throws LiveGatewayConfigError listing the names of missing or invalid variables.
 */
export function readLiveGatewayConfig(env: EnvironmentVariables): IbmGatewayConfig {
  const baseUrl = valueOf(env, LIVE_ENV_NAMES.baseUrl);
  const apiKey = valueOf(env, LIVE_ENV_NAMES.apiKey);
  const model = valueOf(env, LIVE_ENV_NAMES.model);
  const missing = [
    ...(baseUrl === undefined ? [LIVE_ENV_NAMES.baseUrl] : []),
    ...(apiKey === undefined ? [LIVE_ENV_NAMES.apiKey] : []),
    ...(model === undefined ? [LIVE_ENV_NAMES.model] : []),
  ];
  const timeoutMs = parseTimeoutMs(valueOf(env, LIVE_ENV_NAMES.timeoutMs));
  const invalid = [
    ...(baseUrl !== undefined && findBaseUrlProblem(baseUrl) !== undefined
      ? [LIVE_ENV_NAMES.baseUrl]
      : []),
    ...(apiKey !== undefined && !isValidApiKey(apiKey) ? [LIVE_ENV_NAMES.apiKey] : []),
    ...(timeoutMs === undefined ? [LIVE_ENV_NAMES.timeoutMs] : []),
  ];
  const complete =
    baseUrl !== undefined && apiKey !== undefined && model !== undefined && timeoutMs !== undefined;
  if (!complete || invalid.length > 0) {
    throw new LiveGatewayConfigError(missing, invalid);
  }
  return {
    baseUrl,
    apiKey,
    model,
    timeoutMs,
    maxStreamDurationMs: LIVE_MAX_STREAM_DURATION_MS,
    retry: NO_RETRY,
  };
}

/** The live providers share one budget, so the fake-key provider is counted too. */
export interface LiveGateway {
  readonly environment: LiveProviderEnvironment;
  /** Undefined until the first test asked for the provider. */
  summary(): BudgetSummary | undefined;
}

/**
 * Builds the real adapter lazily, on first use. Test files register their cases before the gate
 * decides whether to run, and a skipped run must not need any variable.
 */
export function createLiveGateway(
  env: EnvironmentVariables,
  http: HttpClient = createFetchHttpClient(),
): LiveGateway {
  let budgeted: BudgetedProvider | undefined;
  let config: IbmGatewayConfig | undefined;

  function build(): { budgeted: BudgetedProvider; config: IbmGatewayConfig } {
    if (budgeted === undefined || config === undefined) {
      config = readLiveGatewayConfig(env);
      budgeted = new BudgetedProvider(newProvider(config, http));
    }
    return { budgeted, config };
  }

  return {
    environment: {
      get provider() {
        return build().budgeted;
      },
      withApiKey(apiKey: string) {
        const built = build();
        return built.budgeted.withProvider(newProvider({ ...built.config, apiKey }, http));
      },
    },
    summary: () => budgeted?.summary(),
  };
}

function newProvider(config: IbmGatewayConfig, http: HttpClient): IbmGatewayProvider {
  return new IbmGatewayProvider(config, { http });
}
