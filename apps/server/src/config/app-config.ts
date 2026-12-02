export const ENVIRONMENTS = ["development", "production", "test"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const MODEL_PROVIDER_NAMES = ["ibm-gateway"] as const;
export type ModelProviderName = (typeof MODEL_PROVIDER_NAMES)[number];

interface GatewayTuning {
  readonly timeoutMs: number;
  readonly maxRetries: number;
}

/** No provider selected: the server runs without a model. */
export interface NoGatewayConfig extends GatewayTuning {
  readonly provider: undefined;
}

export interface IbmGatewayEnvConfig extends GatewayTuning {
  readonly provider: "ibm-gateway";
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
}

/** Discriminated by `provider`, so a selected provider always has its required settings. */
export type GatewayConfig = NoGatewayConfig | IbmGatewayEnvConfig;

/**
 * Validated, immutable configuration. Built once at startup by `loadConfig` and passed down
 * by the composition root. Modules never read `process.env` themselves.
 *
 * Contains secrets (`gateway.apiKey`): never log this object as a whole.
 */
export interface AppConfig {
  readonly environment: Environment;
  readonly server: {
    readonly host: string;
    readonly port: number;
  };
  /** Extra browser origins allowed to call the API, as exact `scheme://host[:port]` strings. */
  readonly allowedOrigins: readonly string[];
  readonly logging: {
    readonly level: LogLevel;
  };
  readonly database: {
    /** Absolute file path, or ":memory:" (tests only). */
    readonly path: string;
  };
  readonly gateway: GatewayConfig;
}
