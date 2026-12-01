import { API_KEY_PROBLEM, findBaseUrlProblem, isValidApiKey } from "@anton/model-providers";
import { z } from "zod";
import {
  ENVIRONMENTS,
  LOG_LEVELS,
  MODEL_PROVIDER_NAMES,
  type AppConfig,
  type GatewayConfig,
} from "./app-config.js";
import { ConfigError } from "./config-error.js";

// Loopback until client authentication exists (P5-06).
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;
const DEFAULT_GATEWAY_TIMEOUT_MS = 60_000;
const MAX_GATEWAY_TIMEOUT_MS = 600_000;
const DEFAULT_GATEWAY_MAX_RETRIES = 2;
const MAX_GATEWAY_MAX_RETRIES = 5;
// A bearer key must not travel in cleartext, so plain http is for this machine only.
// WHATWG URL keeps the brackets of an IPv6 host.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type EnvSource = Readonly<Record<string, string | undefined>>;

const wholeNumber = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().min(min).max(max));

function parseHttpUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  return url?.protocol === "http:" || url?.protocol === "https:" ? url : undefined;
}

const gatewayBaseUrl = z
  .string()
  .superRefine((value, context) => {
    // The same rules the adapter enforces itself. The problem text is fixed, never the value.
    const problem = findBaseUrlProblem(value);
    if (problem !== undefined) {
      context.addIssue({ code: "custom", message: problem, continue: false });
    }
  })
  .refine(
    (value) => {
      const url = parseHttpUrl(value);
      return url?.protocol === "https:" || LOOPBACK_HOSTS.has(url?.hostname ?? "");
    },
    { error: "must use https unless the host is localhost, 127.0.0.1 or ::1" },
  );

const GATEWAY_REQUIRED_VARIABLES = [
  "IBM_GATEWAY_BASE_URL",
  "IBM_GATEWAY_API_KEY",
  "IBM_GATEWAY_MODEL",
] as const;

// Keyed by environment variable name, so a failing key is the variable to report.
const envObjectSchema = z.object({
  NODE_ENV: z.enum(ENVIRONMENTS).default("development"),
  ANTON_HOST: z.string().default(DEFAULT_HOST),
  ANTON_PORT: wholeNumber(1, MAX_PORT).default(DEFAULT_PORT),
  ANTON_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  MODEL_PROVIDER: z.enum(MODEL_PROVIDER_NAMES).optional(),
  IBM_GATEWAY_BASE_URL: gatewayBaseUrl.optional(),
  // No default, ever: the key comes from the local environment only.
  IBM_GATEWAY_API_KEY: z.string().refine(isValidApiKey, { error: API_KEY_PROBLEM }).optional(),
  IBM_GATEWAY_MODEL: z.string().optional(),
  IBM_GATEWAY_TIMEOUT_MS: wholeNumber(1, MAX_GATEWAY_TIMEOUT_MS).default(
    DEFAULT_GATEWAY_TIMEOUT_MS,
  ),
  IBM_GATEWAY_MAX_RETRIES: wholeNumber(0, MAX_GATEWAY_MAX_RETRIES).default(
    DEFAULT_GATEWAY_MAX_RETRIES,
  ),
});

// The issue path is the variable name, so the ConfigError names it and never echoes a value.
const envSchema = envObjectSchema.superRefine((values, context) => {
  if (values.MODEL_PROVIDER === undefined) {
    return;
  }
  for (const variable of GATEWAY_REQUIRED_VARIABLES) {
    if (values[variable] === undefined) {
      context.addIssue({
        code: "custom",
        path: [variable],
        message: `required when MODEL_PROVIDER is ${values.MODEL_PROVIDER}`,
      });
    }
  }
});

type EnvValues = z.infer<typeof envSchema>;

/** The schema already guarantees the required variables, so a miss here is a programming error. */
function buildGatewayConfig(values: EnvValues): GatewayConfig {
  const tuning = {
    timeoutMs: values.IBM_GATEWAY_TIMEOUT_MS,
    maxRetries: values.IBM_GATEWAY_MAX_RETRIES,
  };
  if (values.MODEL_PROVIDER === undefined) {
    return { provider: undefined, ...tuning };
  }

  const baseUrl = values.IBM_GATEWAY_BASE_URL;
  const apiKey = values.IBM_GATEWAY_API_KEY;
  const model = values.IBM_GATEWAY_MODEL;
  if (baseUrl === undefined || apiKey === undefined || model === undefined) {
    throw new Error("Gateway settings missing after validation");
  }
  return { provider: values.MODEL_PROVIDER, baseUrl, apiKey, model, ...tuning };
}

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
    gateway: Object.freeze(buildGatewayConfig(values)),
  });
}
