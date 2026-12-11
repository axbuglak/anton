import { DEFAULT_MAX_OFFERED_TOOLS } from "@anton/agent-runtime";
import type { MemoryTopic } from "@anton/domain";
export const ENVIRONMENTS = ["development", "production", "test"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * `localhost-dev`: no login, and the server refuses any non-loopback bind. `required`: every
 * protected route needs a session (ADR-0042), and only then may the server leave loopback.
 */
export const AUTH_MODES = ["localhost-dev", "required"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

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

/** Bounds of one agent run and of the tool output it may consume (P3-04). */
export interface AgentConfig {
  readonly maxToolRounds: number;
  readonly maxToolExecutions: number;
  readonly maxWallClockMs: number;
  readonly maxTransientRetries: number;
  /** Cap on one tool result sent to the model. */
  readonly maxToolResultChars: number;
  /** Cap on all tool results of one run. */
  readonly runResultBudgetChars: number;
  /** Cap on tool schemas sent per model request (P3-06). */
  readonly maxOfferedTools: number;
}

/** Prompt context (P3-05): how much history is sent, and which exact secrets are masked. */
export interface ContextConfig {
  /** Estimated input tokens the context builder aims for. */
  readonly budgetTokens: number;
  /** Exact secret values to mask in every outgoing request. Secrets: never log them. */
  readonly redactionLiterals: readonly string[];
}

// The minimum must hold the system prompt plus one maximum-length user message of the worst
// character class (Cyrillic, about 24.5k estimated tokens), or a valid message could never fit.
// A test proves it against the real prompt and estimator.
export const MIN_CONTEXT_BUDGET_TOKENS = 30_000;
export const MAX_CONTEXT_BUDGET_TOKENS = 500_000;

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  budgetTokens: 60_000,
  redactionLiterals: [],
};

/**
 * Highest configurable cap on one tool result. A framed result is stored as the content of a tool
 * message, and its quotes and backslashes are escaped a second time by the message JSON (up to
 * twice the length), so the cap stays well under half of `MAX_MESSAGE_JSON_LENGTH`. The proof is
 * `tool-result-ceiling.test.ts`: a result that did not fit would fail the run after the tool ran.
 */
export const MAX_CONFIGURED_TOOL_RESULT_CHARS = 400_000;

/** Same values as the agent-runtime defaults, plus the two result caps of the tool pipeline. */
export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  maxToolRounds: 8,
  maxToolExecutions: 16,
  maxWallClockMs: 300_000,
  // 0: the gateway adapter already retries (IBM_GATEWAY_MAX_RETRIES); a loop retry would stack billed requests.
  maxTransientRetries: 0,
  maxToolResultChars: 20_000,
  runResultBudgetChars: 200_000,
  maxOfferedTools: DEFAULT_MAX_OFFERED_TOOLS,
};

/** Retrieval into context (P4-08, ADR-0035). */
export interface RetrievalConfig {
  /**
   * The global switch. Undefined (not set) means "on when a vault is configured or a confirmed
   * memory exists", decided per run. A conversation's own setting wins over both.
   */
  readonly enabled: boolean | undefined;
  /** Share of `context.budgetTokens` the retrieved block may take, in whole percent. */
  readonly budgetSharePercent: number;
  /** Most items (note passages plus memories) one run retrieves. */
  readonly maxItems: number;
}

export const RETRIEVAL_BUDGET_SHARE_RANGE = { min: 1, max: 25 } as const;
export const RETRIEVAL_MAX_ITEMS_RANGE = { min: 1, max: 10 } as const;

export const DEFAULT_RETRIEVAL_CONFIG: RetrievalConfig = {
  enabled: undefined,
  budgetSharePercent: 15,
  maxItems: 5,
};

export interface ObsidianConfig {
  /** Absolute path of the vault. Undefined means the Obsidian integration is off. */
  readonly vaultPath: string | undefined;
  /** Vault-relative folders that are never read, on top of `.obsidian` and `.trash`. */
  readonly excludedFolders: readonly string[];
  /** Watch the vault and index changes as they happen. Manual reindex works either way. */
  readonly watch: boolean;
  /**
   * Explicit opt-in for note creation (P4-06, ADR-0033). False by default. With it on, the
   * `obsidian.create` tool is registered, but it cannot run before the approval policy (P5-01)
   * grants `files.write`.
   */
  readonly writeEnabled: boolean;
  /** Folders note creation may use, each at or below `Anton/`. Empty means no writes. */
  readonly writableFolders: readonly string[];
}

export interface MemoryConfig {
  /**
   * Explicit opt-in for `memory.remember` (P4-07, ADR-0034). False by default. With it on the tool
   * is registered, but it cannot run before the approval policy (P5-01) grants `memory.write`.
   */
  readonly rememberEnabled: boolean;
  /** Topics `memory.remember` refuses. `credentials` is refused whatever this says. */
  readonly deniedTopics: readonly MemoryTopic[];
}

/**
 * Validated, immutable configuration. Built once at startup by `loadConfig` and passed down
 * by the composition root. Modules never read `process.env` themselves.
 *
 * Contains secrets (`gateway.apiKey`, `context.redactionLiterals`): never log this object as a whole.
 */
export interface AppConfig {
  readonly environment: Environment;
  readonly server: {
    readonly host: string;
    readonly port: number;
  };
  /** Extra browser origins allowed to call the API, as exact `scheme://host[:port]` strings. */
  readonly allowedOrigins: readonly string[];
  readonly auth: {
    readonly mode: AuthMode;
    /** True when the bind address is not loopback: cookies are then Secure and `__Host-` prefixed. */
    readonly remote: boolean;
    /** `__Host-` Secure cookie. `ANTON_COOKIE_SECURE`: auto follows a remote bind. */
    readonly cookieSecure: boolean;
    /** The Host of each explicit allowed origin is accepted (required mode, explicit list only). */
    readonly trustOriginHosts: boolean;
  };
  readonly logging: {
    readonly level: LogLevel;
  };
  readonly database: {
    /** Absolute file path, or ":memory:" (tests only). */
    readonly path: string;
  };
  readonly gateway: GatewayConfig;
  readonly agent: AgentConfig;
  readonly context: ContextConfig;
  readonly obsidian: ObsidianConfig;
  readonly memory: MemoryConfig;
  /** Web search (P4-10, ADR-0066). Without a key the `web.search` tool is not registered. */
  readonly webSearch: { readonly braveApiKey: string | undefined };
  readonly retrieval: RetrievalConfig;
  /** Home Assistant (P7-08, ADR-0058). Nothing is registered unless URL, token and an entity are set. */
  readonly homeAssistant: {
    readonly url: string | undefined;
    /** A secret: never logged, never in an error. */
    readonly token: string | undefined;
    readonly configFile: string | undefined;
    readonly allowedEntities: readonly string[];
  };
  /**
   * Absolute path of the user's policy file (P5-01, ADR-0037), read once at startup. Undefined
   * means the built-in defaults. A path that cannot be read or validated stops the server.
   */
  readonly policyFile: string | undefined;
  /** Audit trail (P5-05, ADR-0041). */
  readonly audit: AuditConfig;
  /** Notifications (P7-05, ADR-0054). */
  readonly notifications: NotificationsConfig;
  /** Disk-growth warning thresholds (P10-03, ADR-0064). */
  readonly disk: DiskConfig;
  /** Web Push (P9-03, ADR-0055). Off unless all three VAPID values are set. */
  readonly push: PushConfig;
  /** Telegram (P7-07, ADR-0057). Undefined unless the token and BOTH allowlists are set. */
  readonly telegram: TelegramEnvConfig | undefined;
}

export interface TelegramEnvConfig {
  /** A secret: never logged, never in an error. Masked in every log line and request. */
  readonly botToken: string;
  readonly allowedUserIds: readonly number[];
  readonly allowedChatIds: readonly number[];
}

export interface PushConfig {
  readonly vapid:
    | {
        readonly publicKey: string;
        /** A secret: never logged, never in an error. */
        readonly privateKey: string;
        readonly subject: string;
      }
    | undefined;
  /** Host names (or `*.suffix`) a push endpoint may use. Default: the browser vendors' services. */
  readonly endpointAllowlist: readonly string[];
}

export interface NotificationsConfig {
  /** `HH:MM-HH:MM` in `timeZone`, or undefined for no quiet hours. */
  readonly quietHours: string | undefined;
  /** An IANA zone name. */
  readonly timeZone: string;
  /** New notifications of one kind allowed per ten minutes. Repeats collapse and do not count. */
  readonly rateLimitMax: number;
  /** Read notifications older than this many days are pruned. 0 keeps them. */
  readonly retentionDays: number;
}

export const NOTIFICATION_RATE_LIMIT_RANGE = { min: 1, max: 1000 } as const;
export const DEFAULT_NOTIFICATION_RATE_LIMIT_MAX = 10;
export const NOTIFICATION_RETENTION_DAYS_RANGE = { min: 0, max: 3650 } as const;
export const DEFAULT_NOTIFICATION_RETENTION_DAYS = 90;

/** A threshold of 0 switches that warning off. Sizes are whole megabytes. */
export interface DiskConfig {
  readonly warnDbMb: number;
  readonly warnWalMb: number;
  /** Warn when the data directory has less than this share of its disk free. */
  readonly warnFreePercent: number;
}

export const DISK_WARN_MB_MAX = 10_000_000;
export const DISK_WARN_FREE_PERCENT_MAX = 90;
export const DEFAULT_DISK_CONFIG: DiskConfig = {
  warnDbMb: 1024,
  warnWalMb: 256,
  warnFreePercent: 10,
};

export interface AuditConfig {
  /** Rows older than this many days are pruned. 0 keeps them forever. */
  readonly retentionDays: number;
}

export const AUDIT_RETENTION_DAYS_RANGE = { min: 0, max: 3650 } as const;
export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
