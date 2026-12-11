import { isAbsolute, resolve } from "node:path";
import {
  AGENT_LIMIT_RANGES,
  REDACTION_MARKER,
  TOO_LARGE_MARKER,
  TOOL_DISCOVERY_LIMITS,
} from "@anton/agent-runtime";
import { DEFAULT_DENIED_MEMORY_TOPICS, MAX_RUN_LABEL_LENGTH, MEMORY_TOPICS } from "@anton/domain";
import type { MemoryTopic } from "@anton/domain";
import {
  DEFAULT_PUSH_ENDPOINT_ALLOWLIST,
  derivePublicKey,
  isValidAllowlistEntry,
  parseQuietHours,
} from "@anton/jobs";
import { TELEGRAM_TOKEN_PATTERN } from "@anton/integration-telegram";
import { VaultError, parseExcludedFolder, parseWritableFolder } from "@anton/integration-obsidian";
import { API_KEY_PROBLEM, findBaseUrlProblem, isValidApiKey } from "@anton/model-providers";
import { z } from "zod";
import {
  AUTH_MODES,
  ENVIRONMENTS,
  LOG_LEVELS,
  MODEL_PROVIDER_NAMES,
  DEFAULT_AGENT_CONFIG,
  DEFAULT_CONTEXT_CONFIG,
  AUDIT_RETENTION_DAYS_RANGE,
  DEFAULT_NOTIFICATION_RATE_LIMIT_MAX,
  DEFAULT_NOTIFICATION_RETENTION_DAYS,
  NOTIFICATION_RATE_LIMIT_RANGE,
  NOTIFICATION_RETENTION_DAYS_RANGE,
  DEFAULT_AUDIT_RETENTION_DAYS,
  DEFAULT_DISK_CONFIG,
  DISK_WARN_FREE_PERCENT_MAX,
  DISK_WARN_MB_MAX,
  DEFAULT_RETRIEVAL_CONFIG,
  RETRIEVAL_BUDGET_SHARE_RANGE,
  RETRIEVAL_MAX_ITEMS_RANGE,
  MAX_CONFIGURED_TOOL_RESULT_CHARS,
  MAX_CONTEXT_BUDGET_TOKENS,
  MIN_CONTEXT_BUDGET_TOKENS,
  type AgentConfig,
  type AppConfig,
  type ContextConfig,
  type GatewayConfig,
  type MemoryConfig,
  type RetrievalConfig,
  type TelegramEnvConfig,
  type ObsidianConfig,
} from "./app-config.js";
import { ConfigError } from "./config-error.js";
import { isExactHttpOrigin } from "./exact-origin.js";
import { REPO_ROOT } from "./repo-root.js";

const DEFAULT_HOST = "127.0.0.1";
// Names only. The loopback guard never prints what the operator typed.
const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "::1", "localhost"];
// URL.hostname keeps the brackets of an IPv6 literal.
const LOOPBACK_ORIGIN_HOSTS: readonly string[] = ["127.0.0.1", "[::1]", "localhost"];
const DEFAULT_PORT = 3000;
// The Vite dev server, so the web client can call the API in development. Production serves the
// client from the same origin and needs none.
const DEVELOPMENT_ALLOWED_ORIGINS: readonly string[] = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];
// A personal server has a handful of clients. A short cap keeps the list reviewable.
const MAX_ALLOWED_ORIGINS = 16;
const MAX_PORT = 65_535;
// Gitignored runtime directory (see docs/prds/00-target-architecture.md).
const DEFAULT_DATABASE_PATH = "storage/anton.sqlite";
const IN_MEMORY_DATABASE_PATH = ":memory:";
const DEFAULT_GATEWAY_TIMEOUT_MS = 60_000;
const MAX_GATEWAY_TIMEOUT_MS = 600_000;
const DEFAULT_GATEWAY_MAX_RETRIES = 2;
const MAX_GATEWAY_MAX_RETRIES = 5;
// All tool results of one run together: generous, but bounded so a typo cannot disable the cap.
const MAX_RUN_RESULT_BUDGET_CHARS = 2_000_000;

// Exact secret values to mask. Short ones would mask ordinary words and could match the mask itself.
const MIN_REDACTION_LITERAL_CHARS = 10;
const MAX_REDACTION_LITERAL_CHARS = 200;
const MAX_REDACTION_LITERALS = 50;

export type EnvSource = Readonly<Record<string, string | undefined>>;

// `tooBig` is a fixed text: like every config message it names the rule and never the value.
const wholeNumber = (min: number, max: number, messages: { readonly tooBig?: string } = {}) =>
  z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(
      z
        .number()
        .min(min)
        .max(max, messages.tooBig === undefined ? {} : messages.tooBig),
    );

// A bind address, not a URL: an IP literal or a host name. Whether it may be non-loopback is decided
// together with ANTON_AUTH_MODE below (ADR-0042), so a bad shape and an unsafe combination are
// reported separately. Neither message echoes the value.
const MAX_HOST_LENGTH = 253;
const bindHost = z
  .string()
  .max(MAX_HOST_LENGTH, { error: "must be a host name or an IP address" })
  .regex(/^[A-Za-z0-9.:_-]+$/, { error: "must be a host name or an IP address" });

const allowedOrigins = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin !== ""),
    ),
  ])
  .refine((origins) => origins.every(isExactHttpOrigin), {
    error: "must be comma-separated http(s) origins like http://localhost:5173, without a path",
  })
  .refine((origins) => origins.length <= MAX_ALLOWED_ORIGINS, {
    error: `must list at most ${String(MAX_ALLOWED_ORIGINS)} different origins`,
  });

function isPartOfRedactionMarker(entry: string): boolean {
  return REDACTION_MARKER.includes(entry) || TOO_LARGE_MARKER.includes(entry);
}

// The messages are fixed: a rejected literal is a secret and is never echoed.
const redactionLiterals = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
    ),
  ])
  .refine((entries) => entries.length <= MAX_REDACTION_LITERALS, {
    error: `must list at most ${String(MAX_REDACTION_LITERALS)} values`,
  })
  .refine(
    (entries) =>
      entries.every(
        (entry) =>
          entry.length >= MIN_REDACTION_LITERAL_CHARS &&
          entry.length <= MAX_REDACTION_LITERAL_CHARS,
      ),
    {
      error: `each value must be ${String(MIN_REDACTION_LITERAL_CHARS)} to ${String(MAX_REDACTION_LITERAL_CHARS)} characters`,
    },
  )
  // A value inside a marker would match the mask it leaves behind, so redaction would not be idempotent.
  .refine((entries) => !entries.some(isPartOfRedactionMarker), {
    error: "no value may be part of a redaction marker",
  });

const MAX_EXCLUDED_FOLDERS = 50;
const MAX_WRITABLE_FOLDERS = 10;

function isValidExcludedFolder(entry: string): boolean {
  try {
    parseExcludedFolder(entry);
    return true;
  } catch (error) {
    if (error instanceof VaultError) {
      return false;
    }
    throw error;
  }
}

// Checked with the same parsers the runtime uses, so what is accepted here cannot fail later.
const quietHoursRange = z.string().refine(
  (value) => {
    try {
      parseQuietHours(value);
      return true;
    } catch {
      return false;
    }
  },
  { error: "must look like 22:00-07:00 (two different times, 24-hour clock)" },
);
const timeZoneName = z.string().refine(
  (value) => {
    try {
      parseQuietHours("00:00-01:00", value);
      return true;
    } catch {
      return false;
    }
  },
  { error: "must be an IANA time zone name such as Europe/Berlin" },
);

// The vault is the user's own directory, so a relative path would depend on the working directory.
const vaultPath = z
  .string()
  .trim()
  .refine((value) => !value.includes("\0"), { error: "must be a valid directory path" })
  .refine((value) => isAbsolute(value), { error: "must be an absolute path" });

// No other variable is a switch yet. Blank counts as unset (see withoutBlankValues). The message
// is fixed: a rejected value is never echoed.
const switchValue = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.enum(["true", "1", "false", "0"], { error: "must be true or false" }))
  .transform((value) => value === "true" || value === "1");

// Numeric Telegram ids only, comma separated: a user id or a private chat id is a positive integer
// (a group id is negative and is refused by the integration anyway). Fixed message, no value.
const MAX_TELEGRAM_IDS = 15;
const telegramIdList = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ""),
  )
  .refine(
    (entries) =>
      entries.length <= MAX_TELEGRAM_IDS && entries.every((entry) => /^[1-9]\d{0,14}$/.test(entry)),
    {
      error: `must list at most ${String(MAX_TELEGRAM_IDS)} positive numeric ids, comma separated`,
    },
  )
  .transform((entries) => [...new Set(entries.map(Number))]);

// Each entry goes through the same parser as every runtime path, so what is accepted here cannot
// later fail or mean something else. The messages are fixed: folder names can be private.
const excludedFolders = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
    ),
  ])
  .refine((entries) => entries.length <= MAX_EXCLUDED_FOLDERS, {
    error: `must list at most ${String(MAX_EXCLUDED_FOLDERS)} folders`,
  })
  .refine((entries) => entries.every(isValidExcludedFolder), {
    error: "must be comma-separated folder paths relative to the vault, without .. or a leading /",
  });

// Same parser the vault uses at startup, so a setting accepted here cannot fail there. Each entry
// must be at or below `Anton/`: there is no setting that widens writes beyond it (ADR-0028).
const writableFolders = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
    ),
  ])
  .refine((entries) => entries.length <= MAX_WRITABLE_FOLDERS, {
    error: `must list at most ${String(MAX_WRITABLE_FOLDERS)} folders`,
  })
  .refine(
    (entries) =>
      entries.every((entry) => {
        try {
          parseWritableFolder(entry);
          return true;
        } catch {
          return false;
        }
      }),
    {
      error:
        "must be comma-separated folders at or below Anton/ (exact spelling), without .., .obsidian or .trash",
    },
  );

// A comma-separated list of topic names. The messages are fixed: a rejected value is never echoed.
const deniedMemoryTopics = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry !== ""),
    ),
  ])
  .refine((entries) => entries.every((entry) => isMemoryTopic(entry)), {
    error: `must be comma-separated names from: ${MEMORY_TOPICS.join(", ")}`,
  })
  .transform((entries) => entries as MemoryTopic[]);

function isMemoryTopic(value: string): value is MemoryTopic {
  return (MEMORY_TOPICS as readonly string[]).includes(value);
}

const gatewayBaseUrl = z.string().superRefine((value, context) => {
  // The same rules the adapter enforces itself. The problem text is fixed, never the value.
  const problem = findBaseUrlProblem(value);
  if (problem !== undefined) {
    context.addIssue({ code: "custom", message: problem, continue: false });
  }
});

const GATEWAY_REQUIRED_VARIABLES = [
  "IBM_GATEWAY_BASE_URL",
  "IBM_GATEWAY_API_KEY",
  "IBM_GATEWAY_MODEL",
] as const;

// Keyed by environment variable name, so a failing key is the variable to report.
const envObjectSchema = z.object({
  NODE_ENV: z.enum(ENVIRONMENTS).default("development"),
  ANTON_HOST: bindHost.default(DEFAULT_HOST),
  ANTON_AUTH_MODE: z.enum(AUTH_MODES).default("localhost-dev"),
  ANTON_COOKIE_SECURE: z.enum(["auto", "true", "false"]).default("auto"),
  ANTON_PORT: wholeNumber(1, MAX_PORT).default(DEFAULT_PORT),
  ANTON_ALLOWED_ORIGINS: allowedOrigins.optional(),
  ANTON_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  ANTON_DATABASE_PATH: z
    .string()
    .trim()
    .refine((value) => !value.includes("\0"), { error: "must be a valid file path" })
    .default(DEFAULT_DATABASE_PATH),
  MODEL_PROVIDER: z.enum(MODEL_PROVIDER_NAMES).optional(),
  IBM_GATEWAY_BASE_URL: gatewayBaseUrl.optional(),
  // No default, ever: the key comes from the local environment only.
  IBM_GATEWAY_API_KEY: z.string().refine(isValidApiKey, { error: API_KEY_PROBLEM }).optional(),
  IBM_GATEWAY_MODEL: z
    .string()
    .max(MAX_RUN_LABEL_LENGTH, {
      error: `must be at most ${String(MAX_RUN_LABEL_LENGTH)} characters`,
    })
    .optional(),
  IBM_GATEWAY_TIMEOUT_MS: wholeNumber(1, MAX_GATEWAY_TIMEOUT_MS).default(
    DEFAULT_GATEWAY_TIMEOUT_MS,
  ),
  IBM_GATEWAY_MAX_RETRIES: wholeNumber(0, MAX_GATEWAY_MAX_RETRIES).default(
    DEFAULT_GATEWAY_MAX_RETRIES,
  ),
  ANTON_AGENT_MAX_TOOL_ROUNDS: wholeNumber(
    AGENT_LIMIT_RANGES.maxToolRounds.min,
    AGENT_LIMIT_RANGES.maxToolRounds.max,
  ).default(DEFAULT_AGENT_CONFIG.maxToolRounds),
  ANTON_AGENT_MAX_TOOL_EXECUTIONS: wholeNumber(
    AGENT_LIMIT_RANGES.maxToolExecutions.min,
    AGENT_LIMIT_RANGES.maxToolExecutions.max,
  ).default(DEFAULT_AGENT_CONFIG.maxToolExecutions),
  ANTON_AGENT_MAX_WALL_CLOCK_MS: wholeNumber(
    AGENT_LIMIT_RANGES.maxWallClockMs.min,
    AGENT_LIMIT_RANGES.maxWallClockMs.max,
  ).default(DEFAULT_AGENT_CONFIG.maxWallClockMs),
  ANTON_AGENT_MAX_TRANSIENT_RETRIES: wholeNumber(
    AGENT_LIMIT_RANGES.maxTransientRetries.min,
    AGENT_LIMIT_RANGES.maxTransientRetries.max,
  ).default(DEFAULT_AGENT_CONFIG.maxTransientRetries),
  // Below the tool-registry cap on purpose: the framed result must still fit a stored message row.
  ANTON_TOOL_MAX_RESULT_CHARS: wholeNumber(1, MAX_CONFIGURED_TOOL_RESULT_CHARS, {
    tooBig: `must be at most ${String(MAX_CONFIGURED_TOOL_RESULT_CHARS)} so a result fits a stored message`,
  }).default(DEFAULT_AGENT_CONFIG.maxToolResultChars),
  ANTON_RUN_RESULT_BUDGET_CHARS: wholeNumber(1, MAX_RUN_RESULT_BUDGET_CHARS).default(
    DEFAULT_AGENT_CONFIG.runResultBudgetChars,
  ),
  ANTON_TOOLS_MAX_OFFERED: wholeNumber(
    TOOL_DISCOVERY_LIMITS.min,
    TOOL_DISCOVERY_LIMITS.max,
  ).default(DEFAULT_AGENT_CONFIG.maxOfferedTools),
  ANTON_CONTEXT_BUDGET_TOKENS: wholeNumber(
    MIN_CONTEXT_BUDGET_TOKENS,
    MAX_CONTEXT_BUDGET_TOKENS,
  ).default(DEFAULT_CONTEXT_CONFIG.budgetTokens),
  ANTON_REDACTION_LITERALS: redactionLiterals.optional(),
  // Unset: the built-in policy. The file is the user's, the model can neither read nor change it.
  ANTON_POLICY_FILE: vaultPath.optional(),
  ANTON_AUDIT_RETENTION_DAYS: wholeNumber(
    AUDIT_RETENTION_DAYS_RANGE.min,
    AUDIT_RETENTION_DAYS_RANGE.max,
  ).default(DEFAULT_AUDIT_RETENTION_DAYS),
  // Disk-growth warnings (P10-03, ADR-0064). 0 switches one warning off.
  ANTON_DISK_WARN_DB_MB: wholeNumber(0, DISK_WARN_MB_MAX).default(DEFAULT_DISK_CONFIG.warnDbMb),
  ANTON_DISK_WARN_WAL_MB: wholeNumber(0, DISK_WARN_MB_MAX).default(DEFAULT_DISK_CONFIG.warnWalMb),
  ANTON_DISK_WARN_FREE_PERCENT: wholeNumber(0, DISK_WARN_FREE_PERCENT_MAX).default(
    DEFAULT_DISK_CONFIG.warnFreePercent,
  ),
  // Notifications (P7-05, ADR-0054). Messages are fixed and never echo the value.
  ANTON_NOTIFY_QUIET_HOURS: quietHoursRange.optional(),
  ANTON_NOTIFY_TIME_ZONE: timeZoneName.default("UTC"),
  ANTON_NOTIFY_RATE_LIMIT_MAX: wholeNumber(
    NOTIFICATION_RATE_LIMIT_RANGE.min,
    NOTIFICATION_RATE_LIMIT_RANGE.max,
  ).default(DEFAULT_NOTIFICATION_RATE_LIMIT_MAX),
  ANTON_NOTIFY_RETENTION_DAYS: wholeNumber(
    NOTIFICATION_RETENTION_DAYS_RANGE.min,
    NOTIFICATION_RETENTION_DAYS_RANGE.max,
  ).default(DEFAULT_NOTIFICATION_RETENTION_DAYS),
  // Web Push (P9-03, ADR-0055). All three or none: see the superRefine below. Messages are fixed.
  ANTON_PUSH_VAPID_PUBLIC_KEY: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{87}$/, { error: "must be a 65-byte P-256 key as unpadded base64url" })
    .optional(),
  ANTON_PUSH_VAPID_PRIVATE_KEY: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{43}$/, { error: "must be a 32-byte P-256 key as unpadded base64url" })
    .optional(),
  ANTON_PUSH_VAPID_SUBJECT: z
    .string()
    .trim()
    .max(200)
    .refine((value) => /^mailto:[^\s@]+@[^\s@]+$/.test(value) || isHttpsContact(value), {
      error: "must be a mailto: address or an https:// URL",
    })
    .optional(),
  ANTON_PUSH_ENDPOINT_ALLOWLIST: z
    .string()
    .transform((value) => [
      ...new Set(
        value
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter((entry) => entry !== ""),
      ),
    ])
    .refine((entries) => entries.length >= 1 && entries.length <= 20, {
      error: "must list 1 to 20 push service hosts",
    })
    .refine((entries) => entries.every(isValidAllowlistEntry), {
      error: "must be comma-separated host names, each exact or like *.example.com",
    })
    .optional(),
  // Unset disables the Obsidian integration. Nothing else depends on it.
  OBSIDIAN_VAULT_PATH: vaultPath.optional(),
  OBSIDIAN_EXCLUDE: excludedFolders.optional(),
  // Default on: it only does anything when a vault is configured.
  OBSIDIAN_WATCH: switchValue.default(true),
  // Both are needed for note creation, and both are off by default (ADR-0033).
  OBSIDIAN_WRITE_ENABLED: switchValue.default(false),
  OBSIDIAN_WRITABLE_FOLDERS: writableFolders.optional(),
  // Opt-in for the memory.remember tool (ADR-0034). Off by default, and it cannot run before P5-01.
  MEMORY_REMEMBER_ENABLED: switchValue.default(false),
  // No default, ever. A blank value means "not configured". The message never echoes the key.
  BRAVE_SEARCH_API_KEY: z
    .string()
    .trim()
    .transform((value) => (value === "" ? undefined : value))
    .refine((value) => value === undefined || /^[\x21-\x7e]{8,200}$/.test(value), {
      error: "must be 8 to 200 printable characters without spaces",
    })
    .optional(),
  // Home Assistant (P7-08). The token is a secret: the message never echoes it.
  HOMEASSISTANT_URL: z.string().trim().max(300).optional(),
  HOMEASSISTANT_TOKEN: z
    .string()
    .trim()
    .refine((value) => /^[\x21-\x7e]{16,2048}$/.test(value), {
      error: "must be 16 to 2048 printable characters without spaces",
    })
    .optional(),
  HOMEASSISTANT_CONFIG_FILE: vaultPath.optional(),
  HOMEASSISTANT_ALLOWED_ENTITIES: z
    .string()
    .transform((value) => [
      ...new Set(
        value
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter((entry) => entry !== ""),
      ),
    ])
    .refine(
      (entries) =>
        entries.length <= 100 &&
        entries.every((e) => /^[a-z][a-z0-9_]{0,39}\.[a-z0-9_]{1,39}$/.test(e)),
      { error: "must be comma-separated entity ids such as sensor.living_room_temperature" },
    )
    .optional(),
  // Telegram (P7-07, ADR-0057). The integration exists only when all three are set. A blank value
  // means "not set". The messages never echo a value.
  TELEGRAM_BOT_TOKEN: z
    .string()
    .trim()
    .transform((value) => (value === "" ? undefined : value))
    .refine((value) => value === undefined || TELEGRAM_TOKEN_PATTERN.test(value), {
      error: "must look like <bot id>:<secret> as BotFather gives it",
    })
    .optional(),
  TELEGRAM_ALLOWED_USER_IDS: telegramIdList.optional(),
  TELEGRAM_ALLOWED_CHAT_IDS: telegramIdList.optional(),
  // Unset means the default list. `general` and `location` may be listed too.
  MEMORY_DENIED_CATEGORIES: deniedMemoryTopics.optional(),
  // Unset: on when a vault is configured or a confirmed memory exists (ADR-0035).
  ANTON_RETRIEVAL_ENABLED: switchValue.optional(),
  ANTON_RETRIEVAL_BUDGET_SHARE_PERCENT: wholeNumber(
    RETRIEVAL_BUDGET_SHARE_RANGE.min,
    RETRIEVAL_BUDGET_SHARE_RANGE.max,
  ).default(DEFAULT_RETRIEVAL_CONFIG.budgetSharePercent),
  ANTON_RETRIEVAL_MAX_ITEMS: wholeNumber(
    RETRIEVAL_MAX_ITEMS_RANGE.min,
    RETRIEVAL_MAX_ITEMS_RANGE.max,
  ).default(DEFAULT_RETRIEVAL_CONFIG.maxItems),
});

function isHttpsContact(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// The issue path is the variable name, so the ConfigError names it and never echoes a value.
const envSchema = envObjectSchema.superRefine((values, context) => {
  const pushValues = [
    values.ANTON_PUSH_VAPID_PUBLIC_KEY,
    values.ANTON_PUSH_VAPID_PRIVATE_KEY,
    values.ANTON_PUSH_VAPID_SUBJECT,
  ];
  if (pushValues.some((value) => value !== undefined)) {
    if (pushValues.some((value) => value === undefined)) {
      context.addIssue({
        code: "custom",
        path: ["ANTON_PUSH_VAPID_PUBLIC_KEY"],
        message:
          "ANTON_PUSH_VAPID_PUBLIC_KEY, ANTON_PUSH_VAPID_PRIVATE_KEY and ANTON_PUSH_VAPID_SUBJECT must be set together",
      });
    } else if (
      derivePublicKey(values.ANTON_PUSH_VAPID_PRIVATE_KEY ?? "") !==
      values.ANTON_PUSH_VAPID_PUBLIC_KEY
    ) {
      context.addIssue({
        code: "custom",
        path: ["ANTON_PUSH_VAPID_PUBLIC_KEY"],
        message:
          "does not belong to ANTON_PUSH_VAPID_PRIVATE_KEY (generate a pair with pnpm push:vapid)",
      });
    }
  }
  // Fail closed: leaving loopback needs authentication AND an explicit list of the origins that
  // may reach the server. The development default list does not count (ADR-0042).
  if (!LOOPBACK_HOSTS.includes(values.ANTON_HOST)) {
    if (values.ANTON_AUTH_MODE !== "required") {
      context.addIssue({
        code: "custom",
        path: ["ANTON_HOST"],
        message: "must be 127.0.0.1, ::1 or localhost unless ANTON_AUTH_MODE is required",
      });
    } else if ((values.ANTON_ALLOWED_ORIGINS ?? []).length === 0) {
      context.addIssue({
        code: "custom",
        path: ["ANTON_ALLOWED_ORIGINS"],
        message: "required when ANTON_HOST is not loopback: list the exact origins clients use",
      });
    }
  }
  if (values.ANTON_AUTH_MODE === "required" && values.ANTON_COOKIE_SECURE !== "false") {
    // A token over cleartext http is readable by anyone on the path. Loopback http is fine.
    const cleartext = (values.ANTON_ALLOWED_ORIGINS ?? []).some(
      (origin) =>
        origin.startsWith("http://") && !LOOPBACK_ORIGIN_HOSTS.includes(new URL(origin).hostname),
    );
    if (cleartext) {
      context.addIssue({
        code: "custom",
        path: ["ANTON_ALLOWED_ORIGINS"],
        message:
          "must be https:// for a non-loopback origin when ANTON_AUTH_MODE is required (or set ANTON_COOKIE_SECURE=false explicitly)",
      });
    }
  }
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

function buildAgentConfig(values: EnvValues): AgentConfig {
  return {
    maxToolRounds: values.ANTON_AGENT_MAX_TOOL_ROUNDS,
    maxToolExecutions: values.ANTON_AGENT_MAX_TOOL_EXECUTIONS,
    maxWallClockMs: values.ANTON_AGENT_MAX_WALL_CLOCK_MS,
    maxTransientRetries: values.ANTON_AGENT_MAX_TRANSIENT_RETRIES,
    maxToolResultChars: values.ANTON_TOOL_MAX_RESULT_CHARS,
    runResultBudgetChars: values.ANTON_RUN_RESULT_BUDGET_CHARS,
    maxOfferedTools: values.ANTON_TOOLS_MAX_OFFERED,
  };
}

function buildContextConfig(values: EnvValues): ContextConfig {
  return {
    budgetTokens: values.ANTON_CONTEXT_BUDGET_TOKENS,
    redactionLiterals: Object.freeze(values.ANTON_REDACTION_LITERALS ?? []),
  };
}

function buildObsidianConfig(values: EnvValues): ObsidianConfig {
  return {
    vaultPath: values.OBSIDIAN_VAULT_PATH,
    excludedFolders: Object.freeze(values.OBSIDIAN_EXCLUDE ?? []),
    watch: values.OBSIDIAN_WATCH,
    writeEnabled: values.OBSIDIAN_WRITE_ENABLED,
    writableFolders: Object.freeze(values.OBSIDIAN_WRITABLE_FOLDERS ?? []),
  };
}

/** Present only with the token AND both non-empty allowlists: a half-set integration stays off. */
function buildTelegramConfig(values: EnvValues): TelegramEnvConfig | undefined {
  const token = values.TELEGRAM_BOT_TOKEN;
  const users = values.TELEGRAM_ALLOWED_USER_IDS ?? [];
  const chats = values.TELEGRAM_ALLOWED_CHAT_IDS ?? [];
  if (token === undefined || users.length === 0 || chats.length === 0) return undefined;
  return Object.freeze({
    botToken: token,
    allowedUserIds: Object.freeze(users),
    allowedChatIds: Object.freeze(chats),
  });
}

function buildMemoryConfig(values: EnvValues): MemoryConfig {
  return {
    rememberEnabled: values.MEMORY_REMEMBER_ENABLED,
    deniedTopics: Object.freeze(
      values.MEMORY_DENIED_CATEGORIES ?? [...DEFAULT_DENIED_MEMORY_TOPICS],
    ),
  };
}

function buildRetrievalConfig(values: EnvValues): RetrievalConfig {
  return {
    enabled: values.ANTON_RETRIEVAL_ENABLED,
    budgetSharePercent: values.ANTON_RETRIEVAL_BUDGET_SHARE_PERCENT,
    maxItems: values.ANTON_RETRIEVAL_MAX_ITEMS,
  };
}

function resolveAllowedOrigins(values: EnvValues): readonly string[] {
  if (values.ANTON_ALLOWED_ORIGINS !== undefined) {
    return Object.freeze(values.ANTON_ALLOWED_ORIGINS);
  }
  return values.NODE_ENV === "development" ? DEVELOPMENT_ALLOWED_ORIGINS : [];
}

/** A relative path means "inside the repository", never "inside whatever directory we started in". */
function resolveDatabasePath(path: string): string {
  if (path === IN_MEMORY_DATABASE_PATH || isAbsolute(path)) {
    return path;
  }
  return resolve(REPO_ROOT, path);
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
    allowedOrigins: resolveAllowedOrigins(values),
    auth: Object.freeze({
      mode: values.ANTON_AUTH_MODE,
      remote: !LOOPBACK_HOSTS.includes(values.ANTON_HOST),
      cookieSecure:
        values.ANTON_COOKIE_SECURE === "auto"
          ? !LOOPBACK_HOSTS.includes(values.ANTON_HOST)
          : values.ANTON_COOKIE_SECURE === "true",
      trustOriginHosts:
        values.ANTON_AUTH_MODE === "required" && values.ANTON_ALLOWED_ORIGINS !== undefined,
    }),
    logging: Object.freeze({ level: values.ANTON_LOG_LEVEL }),
    database: Object.freeze({ path: resolveDatabasePath(values.ANTON_DATABASE_PATH) }),
    gateway: Object.freeze(buildGatewayConfig(values)),
    agent: Object.freeze(buildAgentConfig(values)),
    context: Object.freeze(buildContextConfig(values)),
    obsidian: Object.freeze(buildObsidianConfig(values)),
    memory: Object.freeze(buildMemoryConfig(values)),
    webSearch: Object.freeze({ braveApiKey: values.BRAVE_SEARCH_API_KEY }),
    retrieval: Object.freeze(buildRetrievalConfig(values)),
    homeAssistant: Object.freeze({
      url: values.HOMEASSISTANT_URL,
      token: values.HOMEASSISTANT_TOKEN,
      configFile: values.HOMEASSISTANT_CONFIG_FILE,
      allowedEntities: Object.freeze(values.HOMEASSISTANT_ALLOWED_ENTITIES ?? []),
    }),
    policyFile: values.ANTON_POLICY_FILE,
    audit: Object.freeze({ retentionDays: values.ANTON_AUDIT_RETENTION_DAYS }),
    disk: Object.freeze({
      warnDbMb: values.ANTON_DISK_WARN_DB_MB,
      warnWalMb: values.ANTON_DISK_WARN_WAL_MB,
      warnFreePercent: values.ANTON_DISK_WARN_FREE_PERCENT,
    }),
    notifications: Object.freeze({
      quietHours: values.ANTON_NOTIFY_QUIET_HOURS,
      timeZone: values.ANTON_NOTIFY_TIME_ZONE,
      rateLimitMax: values.ANTON_NOTIFY_RATE_LIMIT_MAX,
      retentionDays: values.ANTON_NOTIFY_RETENTION_DAYS,
    }),
    telegram: buildTelegramConfig(values),
    push: Object.freeze({
      vapid:
        values.ANTON_PUSH_VAPID_PUBLIC_KEY === undefined ||
        values.ANTON_PUSH_VAPID_PRIVATE_KEY === undefined ||
        values.ANTON_PUSH_VAPID_SUBJECT === undefined
          ? undefined
          : Object.freeze({
              publicKey: values.ANTON_PUSH_VAPID_PUBLIC_KEY,
              privateKey: values.ANTON_PUSH_VAPID_PRIVATE_KEY,
              subject: values.ANTON_PUSH_VAPID_SUBJECT,
            }),
      endpointAllowlist: Object.freeze(
        values.ANTON_PUSH_ENDPOINT_ALLOWLIST ?? [...DEFAULT_PUSH_ENDPOINT_ALLOWLIST],
      ),
    }),
  });
}
