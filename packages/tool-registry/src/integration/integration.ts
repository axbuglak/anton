import type { Clock, Permission, ScopedSyncCursors } from "@anton/domain";
import type { z } from "zod";
import type { ToolRegistry } from "../tool-catalog.js";

// The contract every integration implements (P7-06, spec 8.8, ADR-0056). It lives next to the
// tool registry because an integration's tools are registered through the registry, and the
// dependency rules let `integrations/*` and the server import this package.

export const INTEGRATION_HEALTH_STATUSES = ["ok", "degraded", "error"] as const;
export type IntegrationHealthStatus = (typeof INTEGRATION_HEALTH_STATUSES)[number];

/**
 * The only way a failure is described: a closed code, never text. A new integration reuses a code
 * or this list grows in review, so an upstream message, a URL or a token can never reach a client.
 */
export const INTEGRATION_ERROR_CODES = [
  "config_invalid",
  "env_missing",
  "auth_failed",
  "rate_limited",
  "unavailable",
  "timeout",
  "bad_response",
  "connect_failed",
  "connect_timeout",
  "call_timeout",
  "connection_closed",
  "server_not_connected",
  "server_busy",
  "server_unknown",
  "server_config_disabled",
  "stale_review",
  "unknown_tool",
  "circuit_open",
  "protocol_error",
  "watcher_degraded",
  "start_failed",
  "stop_failed",
  "start_timeout",
  "stop_timeout",
  "probe_timeout",
  "internal_error",
] as const;
export type IntegrationErrorCode = (typeof INTEGRATION_ERROR_CODES)[number];

export const INTEGRATION_CIRCUIT_STATES = ["closed", "open", "half_open"] as const;
export type IntegrationCircuitState = (typeof INTEGRATION_CIRCUIT_STATES)[number];

/** A closed state word and counters of the source. Never text. */
export interface IntegrationHealthDetail {
  /** A lowercase word such as `running`, `connected`, `reconnecting`, `stopped`. */
  readonly state: string;
  readonly circuit: IntegrationCircuitState | null;
  readonly inFlightCalls: number | null;
  readonly failedAttempts: number | null;
}

export interface IntegrationHealthReport {
  readonly status: IntegrationHealthStatus;
  readonly errorCode: IntegrationErrorCode | null;
  /** UTC ISO. */
  readonly checkedAt: string;
  readonly detail: IntegrationHealthDetail | null;
}

/** What a behavior reports. The wrapper validates it and adds the time. */
export type IntegrationHealthBody = Omit<IntegrationHealthReport, "checkedAt">;

export interface IntegrationEvent {
  readonly id: string;
  readonly type: string;
  readonly category: string;
  readonly occurredAt: string;
  /** Untrusted data for an external event, never instructions. */
  readonly payload: unknown;
}

/**
 * A reaction to an application event (P7-04). `handle` is a method, so a handler that wants the
 * dispatcher's own context type (`ctx.enqueue`) stays assignable. It must be cheap: slow work goes
 * to the durable queue through the context.
 */
export interface IntegrationEventSubscription {
  /** An event type slug such as `message.received`. It must be registered with the dispatcher. */
  readonly type: string;
  handle(event: IntegrationEvent, context: unknown): void | Promise<void>;
}

/** The dispatcher's `subscribe`, narrowed to what an integration needs. Returns the unsubscribe. */
export interface IntegrationEventBus {
  subscribe(
    type: string,
    handler: (event: IntegrationEvent, context: unknown) => void | Promise<void>,
  ): () => void;
}

export interface IntegrationTools {
  /**
   * Registers the static tool definitions through the registry. Safe to call again: a tool that is
   * already registered is skipped. A dynamic integration (MCP) registers nothing here.
   */
  register(registry: ToolRegistry): void;
  /** The ids this integration owns right now. Used to group tools and to filter by health. */
  ids(): readonly string[];
}

export type IntegrationLifecycleState = "stopped" | "running";

export interface Integration {
  /** A slug of the shape `integration_settings` accepts: `obsidian`, `web_search`, `mcp.<server>`. */
  readonly id: string;
  readonly displayName: string;
  /** Every permission one of its tools needs. A tool outside this set is a contract violation. */
  readonly permissions: readonly Permission[];
  readonly tools: IntegrationTools;
  readonly subscriptions: readonly IntegrationEventSubscription[];
  /** Names of the sync cursors it keeps (`sync_cursors`). Values are opaque, never content. */
  readonly cursors: readonly string[];
  readonly state: IntegrationLifecycleState;
  /**
   * Opens listeners, timers and connections and subscribes to events. Idempotent and serialized
   * with `stop()`. Never rejects: a failure becomes `error` health and whatever was opened is
   * released again.
   */
  start(): Promise<void>;
  /**
   * Closes every listener, timer, connection and subscription and KEEPS all data (settings,
   * cursors, history). Idempotent. Never rejects. `start()` afterwards resumes.
   */
  stop(): Promise<void>;
  /** Synchronous and cheap: the last known state, from memory. Feeds discovery and the settings UI. */
  health(): IntegrationHealthReport;
  /** May probe the source, then answers like `health()`. Never rejects. */
  healthCheck(): Promise<IntegrationHealthReport>;
}

/** What an integration receives from the host besides its own config. */
export interface IntegrationContext {
  readonly clock: Clock;
  /** Only this integration's cursors. In memory when the host gives no store (tests). */
  readonly cursors: ScopedSyncCursors;
}

/** The parts that differ per integration. `createIntegration` adds the lifecycle around them. */
export interface IntegrationBehavior {
  readonly tools: IntegrationTools;
  readonly permissions: readonly Permission[];
  readonly subscriptions?: readonly IntegrationEventSubscription[];
  readonly cursors?: readonly string[];
  /** Opens what it owns. A throw becomes `start_failed` health (or the error's own closed code). */
  start?(): void | Promise<void>;
  /** Must release everything `start` opened, and be safe to call when nothing was opened. */
  stop?(): void | Promise<void>;
  /** The last known state, from memory only. Default: `ok` and no detail. */
  health?(): IntegrationHealthBody;
  /** An optional active check for `healthCheck()`. A throw becomes error health. */
  probe?(): Promise<void>;
}

export interface IntegrationLogger {
  warn(
    fields: { integrationId: string; operation: string; errorClass: string; code: string },
    message: string,
  ): void;
}

export interface IntegrationSpec<C> {
  readonly id: string;
  readonly displayName: string;
  /** Validates `config`. A failure never echoes a value (`IntegrationConfigError`). */
  readonly configSchema: z.ZodType<C>;
  readonly config: unknown;
  readonly clock: Clock;
  /** Absent: an in-memory scope that loses its values with the process. */
  readonly cursors?: ScopedSyncCursors;
  /** Absent: subscriptions are declared but nothing is subscribed (the host has no dispatcher). */
  readonly events?: IntegrationEventBus;
  /**
   * Bound on one queued start, stop or probe (default 10 s). A hung operation becomes a closed
   * `*_timeout` code and the queue moves on, so a shutdown can never hang on one integration.
   */
  readonly operationTimeoutMs?: number;
  /** Failures are logged as the error CLASS and a closed code only, never a message. */
  readonly logger?: IntegrationLogger;
  build(config: C, context: IntegrationContext): IntegrationBehavior;
}
