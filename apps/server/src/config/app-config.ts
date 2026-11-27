export const ENVIRONMENTS = ["development", "production", "test"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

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
  readonly logging: {
    readonly level: LogLevel;
  };
  /** Model gateway settings. All optional until the gateway adapter exists (P1-04). */
  readonly gateway: {
    readonly provider: string | undefined;
    readonly baseUrl: string | undefined;
    readonly apiKey: string | undefined;
    readonly model: string | undefined;
    readonly timeoutMs: number;
  };
}
