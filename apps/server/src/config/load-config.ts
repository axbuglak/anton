import { z } from "zod";
import { ENVIRONMENTS, LOG_LEVELS, type AppConfig } from "./app-config.js";
import { ConfigError } from "./config-error.js";

// Loopback until client authentication exists (P5-06).
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;
const DEFAULT_GATEWAY_TIMEOUT_MS = 60_000;
const MAX_GATEWAY_TIMEOUT_MS = 600_000;

export type EnvSource = Readonly<Record<string, string | undefined>>;

const wholeNumber = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().min(min).max(max));

// Keyed by environment variable name, so a failing key is the variable to report.
const envSchema = z.object({
  NODE_ENV: z.enum(ENVIRONMENTS).default("development"),
  ANTON_HOST: z.string().default(DEFAULT_HOST),
  ANTON_PORT: wholeNumber(1, MAX_PORT).default(DEFAULT_PORT),
  ANTON_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  MODEL_PROVIDER: z.string().optional(),
  IBM_GATEWAY_BASE_URL: z.url().optional(),
  IBM_GATEWAY_API_KEY: z.string().optional(),
  IBM_GATEWAY_MODEL: z.string().optional(),
  IBM_GATEWAY_TIMEOUT_MS: wholeNumber(1, MAX_GATEWAY_TIMEOUT_MS).default(
    DEFAULT_GATEWAY_TIMEOUT_MS,
  ),
});

/** `.env.example` ships blank placeholders, so a blank value means "not set". */
function withoutBlankValues(env: EnvSource): Record<string, string> {
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== "",
  );
  return Object.fromEntries(entries);
}

/**
 * Pure: reads only the given env, so tests pass their own. Throws `ConfigError` listing every
 * invalid variable, without echoing any value.
 */
export function loadConfig(env: EnvSource): AppConfig {
  const parsed = envSchema.safeParse(withoutBlankValues(env));
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? "(unknown)"),
        problem: issue.message,
      })),
    );
  }

  const values = parsed.data;
  return Object.freeze({
    environment: values.NODE_ENV,
    server: Object.freeze({ host: values.ANTON_HOST, port: values.ANTON_PORT }),
    logging: Object.freeze({ level: values.ANTON_LOG_LEVEL }),
    gateway: Object.freeze({
      provider: values.MODEL_PROVIDER,
      baseUrl: values.IBM_GATEWAY_BASE_URL,
      apiKey: values.IBM_GATEWAY_API_KEY,
      model: values.IBM_GATEWAY_MODEL,
      timeoutMs: values.IBM_GATEWAY_TIMEOUT_MS,
    }),
  });
}
