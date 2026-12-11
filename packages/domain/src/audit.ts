/**
 * The audit trail (P5-05, spec 9.10, ADR-0041). Append-only facts about what happened: who, what,
 * to which resource, and a small metadata object that holds ids, hashes, sizes, statuses and
 * reason codes ONLY. Never arguments, note or memory text, prompts, summaries, paths or secrets.
 *
 * The domain has no dependencies, so the per-event "strict object" schemas are a small table
 * checked by `validateNewAuditEvent`: an unknown key, a missing required key, or a value outside
 * its kind is refused. The SQL CHECKs in migration 0009 repeat the closed lists below and a test
 * links the two.
 */

import { POLICY_DECISIONS, POLICY_REASON_CODES } from "./tool-policy.js";
import { RUN_TRANSITION_REASONS, TERMINAL_RUN_STATUSES } from "./run.js";
import {
  TOOL_EXECUTION_STATUSES,
  TOOL_FAILURE_CODES,
  TOOL_REJECTION_REASONS,
} from "./tool-execution.js";
import { RUN_ERROR_CODE_VALUES } from "./run-validation.js";
import { SESSION_KINDS } from "./auth.js";
import { APPROVAL_CHANNELS } from "./approval.js";

/** Who caused the event. Only values that exist today: a person, the application, the model. */
export const AUDIT_ACTORS = ["user", "system", "model"] as const;
export type AuditActor = (typeof AUDIT_ACTORS)[number];

export const AUDIT_EVENT_TYPES = [
  "run.started",
  "run.finished",
  "model.used",
  "tool.requested",
  "tool.executed",
  "policy.decision",
  "approval.created",
  "approval.decided",
  "approval.consumed",
  "approval.expired",
  "approval.revoked",
  "side_effect.outcome",
  "error.recorded",
  "settings.changed",
  "auth.paired",
  "auth.session_created",
  "auth.session_revoked",
  "integration.toggled",
  "integration.pin_decided",
  "job.cancelled",
  "job.retried",
  "schedule.paused",
  "schedule.resumed",
  "integration.sender_rejected",
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export const AUDIT_RESOURCE_TYPES = [
  "run",
  "tool_execution",
  "approval",
  "conversation",
  "session",
  "integration",
  "job",
  "schedule",
] as const;
export type AuditResourceType = (typeof AUDIT_RESOURCE_TYPES)[number];

const RESOURCE_ID_PREFIX: Record<AuditResourceType, string> = {
  run: "run_",
  tool_execution: "exec_",
  approval: "apr_",
  conversation: "conv_",
  session: "ses_",
  integration: "intg_",
  job: "job_",
  schedule: "sch_",
};

/** Settings whose change is audited, by name. The value is never recorded. */
export const AUDIT_SETTING_NAMES = ["conversation.retrieval_enabled"] as const;

/** What a user decided about the tools of an MCP server (P6-04). */
export const INTEGRATION_PIN_DECISIONS = ["approved", "rejected", "revoked"] as const;
export type IntegrationPinDecision = (typeof INTEGRATION_PIN_DECISIONS)[number];

/**
 * A message or a button press from someone outside the owner allowlist (P7-07, ADR-0057). Closed
 * lists: the reason says which check failed, never who the sender is (a hash only) or what was said.
 */
export const SENDER_REJECTION_SOURCES = ["message", "callback"] as const;
export const SENDER_REJECTION_REASONS = [
  "user_not_allowed",
  "chat_not_allowed",
  "chat_not_private",
  "sender_unknown",
] as const;

const FNV_PRIME = 0x01000193;
const FNV_SEEDS = [0x811c9dc5, 0x9747b28c] as const;

/**
 * The audit resource id of an integration: `intg_` plus 16 hex digits of two seeded FNV-1a
 * hashes of the integration id. Resource ids are plain alphanumerics (and the table forbids
 * anything else), while integration ids carry `.`, `-` and `_`. The exact id is in the metadata;
 * this value is only a stable label for filtering, so a non-cryptographic hash is enough here.
 */
export function integrationResourceId(integrationId: string): string {
  const parts = FNV_SEEDS.map((seed) => {
    let hash = seed;
    for (let index = 0; index < integrationId.length; index += 1) {
      hash = Math.imul(hash ^ integrationId.charCodeAt(index), FNV_PRIME) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  });
  return `intg_${parts.join("")}`;
}

/** What a cancel did: the job stopped now, or a running job was asked to stop (P7-09). */
export const JOB_CANCEL_OUTCOMES = ["cancelled", "cancel_requested"] as const;
export const SCHEDULE_AUDIT_KINDS = ["once", "cron", "interval"] as const;
export const SCHEDULE_PAUSE_REASONS = ["user", "dead_letters"] as const;

/** Permissions whose tools change something outside Anton: their outcome gets its own event. */
export const SIDE_EFFECT_PERMISSIONS = [
  "files.write",
  "memory.write",
  "schedule.write",
  "email.send",
  "homeassistant.control",
  "browser.act",
  "system.execute",
] as const;

/** Largest stored metadata text (JSON). Events are small by design. */
export const MAX_AUDIT_METADATA_CHARS = 1024;
export const MAX_AUDIT_LIST_LIMIT = 200;
export const DEFAULT_AUDIT_LIST_LIMIT = 50;

export type AuditMetadataValue = string | number | boolean;
export type AuditMetadata = Readonly<Record<string, AuditMetadataValue>>;

/** What a caller records. `undefined` metadata values are dropped before validation. */
export interface NewAuditEvent {
  readonly type: AuditEventType;
  readonly actor: AuditActor;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly runId?: string | null;
  readonly metadata: Readonly<Record<string, AuditMetadataValue | undefined>>;
}

export interface AuditEvent {
  /** `aud_` plus a ULID. */
  readonly id: string;
  /** Insertion order: increases with every event and is never reused, even after a prune. */
  readonly seq: number;
  /** UTC ISO string. */
  readonly occurredAt: string;
  readonly type: AuditEventType;
  readonly actor: AuditActor;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly runId: string | null;
  readonly metadata: AuditMetadata;
}

export interface AuditQuery {
  readonly runId?: string;
  readonly type?: AuditEventType;
  /** Inclusive UTC ISO bounds on `occurredAt`. */
  readonly from?: string;
  readonly to?: string;
  /** 1..`MAX_AUDIT_LIST_LIMIT`. Default `DEFAULT_AUDIT_LIST_LIMIT`. */
  readonly limit?: number;
  /** `asc` (oldest first, the timeline order) or `desc`. Default `asc`. */
  readonly order?: "asc" | "desc";
  /** The `nextCursor` of the previous page. Opaque. */
  readonly cursor?: string;
}

export interface AuditPage {
  readonly items: readonly AuditEvent[];
  /** `seq` of stored rows that failed validation and were skipped. Never their content. */
  readonly unreadable: readonly number[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export type AuditErrorCode = "invalid_event" | "write_failed" | "invalid_query" | "corrupt_row";

const AUDIT_ERROR_MESSAGES: Record<AuditErrorCode, string> = {
  invalid_event: "The audit event is not valid.",
  write_failed: "The audit event could not be stored.",
  invalid_query: "The audit query is not valid.",
  corrupt_row: "A stored audit row failed validation.",
};

/** Fixed text: the event content and storage errors never end up in a message. */
export class AuditError extends Error {
  readonly code: AuditErrorCode;

  constructor(code: AuditErrorCode) {
    super(AUDIT_ERROR_MESSAGES[code]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

/** Called by a telemetry write that failed: the code and event type only, never content. */
export type AuditFailureReporter = (code: AuditErrorCode, type: AuditEventType) => void;

/** The write side that other modules receive. */
export interface AuditSink {
  /**
   * FAIL CLOSED. Stores the event or throws `AuditError`. Used for security-relevant facts
   * (approval changes, policy decisions), inside the same transaction as the state change, so a
   * failure rolls the change back.
   */
  record(event: NewAuditEvent): void;
  /**
   * BEST EFFORT. Never throws: a failure is reported by code to the reporter the log was built
   * with, and the caller carries on. Used for telemetry (run lifecycle, tool timing, errors).
   */
  recordTelemetry(event: NewAuditEvent): void;
}

export interface AuditLog extends AuditSink {
  list(query: AuditQuery): AuditPage;
}

/**
 * The only way rows are removed (documented retention job, ADR-0041). Deletes events strictly
 * older than `olderThan` (UTC ISO) and returns how many. No route, tool or API reaches it.
 */
export interface AuditRetention {
  prune(olderThan: string): number;
}

// --- strict metadata schemas -------------------------------------------------------------

type Kind =
  | "id"
  | "hash"
  | "count"
  | "flag"
  | "iso"
  | "code"
  | "label"
  | "slug"
  | { readonly oneOf: readonly string[] };

interface Field {
  readonly kind: Kind;
  readonly optional?: true;
}

const required = (kind: Kind): Field => ({ kind });
const optional = (kind: Kind): Field => ({ kind, optional: true });

const TOOL_AND_HASH = {
  toolId: required("code"),
  argumentsHash: required("hash"),
} as const;

/** Every event type has exactly one schema. Adding a type without one fails to compile. */
const METADATA_SCHEMAS: Record<AuditEventType, Readonly<Record<string, Field>>> = {
  "run.started": { conversationId: required("id") },
  "run.finished": {
    status: required({ oneOf: TERMINAL_RUN_STATUSES }),
    reason: required({ oneOf: RUN_TRANSITION_REASONS }),
  },
  "model.used": { providerId: required("label"), modelId: optional("label") },
  "tool.requested": { callOrdinal: required("count") },
  "policy.decision": {
    ...TOOL_AND_HASH,
    decision: required({ oneOf: POLICY_DECISIONS }),
    reason: required({ oneOf: POLICY_REASON_CODES }),
  },
  "tool.executed": {
    toolId: optional("code"),
    argumentsHash: optional("hash"),
    status: required({ oneOf: TOOL_EXECUTION_STATUSES }),
    rejectionReason: optional({ oneOf: TOOL_REJECTION_REASONS }),
    failureCode: optional({ oneOf: TOOL_FAILURE_CODES }),
    durationMs: optional("count"),
    resultChars: optional("count"),
    truncated: optional("flag"),
  },
  "approval.created": {
    ...TOOL_AND_HASH,
    // The summary can quote user text: only its length is kept.
    summaryLength: required("count"),
    expiresAt: required("iso"),
  },
  // `channel` (P7-07): where the user decided. Optional, so rows written before it still validate.
  "approval.decided": {
    ...TOOL_AND_HASH,
    status: required({ oneOf: ["approved", "rejected"] }),
    channel: optional({ oneOf: APPROVAL_CHANNELS }),
  },
  "approval.consumed": {
    ...TOOL_AND_HASH,
    executionId: required("id"),
    channel: optional({ oneOf: APPROVAL_CHANNELS }),
  },
  "approval.expired": { ...TOOL_AND_HASH },
  "approval.revoked": { ...TOOL_AND_HASH },
  "side_effect.outcome": {
    toolId: required("code"),
    status: required({ oneOf: TOOL_EXECUTION_STATUSES }),
    approvalId: optional("id"),
  },
  "error.recorded": {
    code: required({ oneOf: RUN_ERROR_CODE_VALUES }),
    retryable: optional("flag"),
    attempt: optional("count"),
  },
  "settings.changed": { setting: required({ oneOf: AUDIT_SETTING_NAMES }) },
  // Who is behind a session is never recorded: the session id is the resource, the kind is enough.
  "auth.paired": { kind: required({ oneOf: SESSION_KINDS }) },
  "auth.session_created": { kind: required({ oneOf: SESSION_KINDS }) },
  "auth.session_revoked": { kind: required({ oneOf: SESSION_KINDS }) },
  // P6-04 (ADR-0047). The integration id is a config-authored slug and a tool id a registry id:
  // never a description, a tool's raw name or any server text.
  "integration.toggled": {
    integrationId: required("slug"),
    toolId: optional("code"),
    enabled: required("flag"),
  },
  "integration.pin_decided": {
    integrationId: required("slug"),
    decision: required({ oneOf: INTEGRATION_PIN_DECISIONS }),
    toolListHash: required("hash"),
    toolCount: required("count"),
  },
  // P7-09 (ADR-0059). Ids, closed codes and kinds only: never a payload, a reminder text or an
  // error message. The job or schedule id is the resource.
  "job.cancelled": { outcome: required({ oneOf: JOB_CANCEL_OUTCOMES }) },
  "job.retried": { errorCode: optional("code") },
  "schedule.paused": { scheduleKind: required({ oneOf: SCHEDULE_AUDIT_KINDS }) },
  "schedule.resumed": {
    scheduleKind: required({ oneOf: SCHEDULE_AUDIT_KINDS }),
    previousPauseReason: optional({ oneOf: SCHEDULE_PAUSE_REASONS }),
  },
  // P7-07 (ADR-0057). The sender is a keyed hash (HMAC) of the numeric id, never the id, a name or
  // any text of the message. The writer collapses repeats from one sender into one row per window.
  "integration.sender_rejected": {
    integrationId: required("slug"),
    source: required({ oneOf: SENDER_REJECTION_SOURCES }),
    reason: required({ oneOf: SENDER_REJECTION_REASONS }),
    senderHash: optional("hash"),
  },
};

const SLUG_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const ID_PATTERN = /^[a-z]{2,8}_[A-Za-z0-9]{1,64}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const CODE_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/;
const MAX_COUNT = 1_000_000_000_000;

function isIso(value: string): boolean {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

function fits(kind: Kind, value: unknown): boolean {
  if (typeof kind === "object") return typeof value === "string" && kind.oneOf.includes(value);
  switch (kind) {
    case "id":
      return typeof value === "string" && ID_PATTERN.test(value);
    case "hash":
      return typeof value === "string" && HASH_PATTERN.test(value);
    case "code":
      return typeof value === "string" && CODE_PATTERN.test(value);
    case "label":
      return typeof value === "string" && LABEL_PATTERN.test(value);
    case "slug":
      return typeof value === "string" && SLUG_PATTERN.test(value);
    case "iso":
      return typeof value === "string" && isIso(value);
    case "flag":
      return typeof value === "boolean";
    case "count":
      return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT
      );
  }
}

function fail(): never {
  throw new AuditError("invalid_event");
}

export function isAuditEventType(value: unknown): value is AuditEventType {
  return AUDIT_EVENT_TYPES.includes(value as AuditEventType);
}

export function isAuditActor(value: unknown): value is AuditActor {
  return AUDIT_ACTORS.includes(value as AuditActor);
}

export function isAuditResourceType(value: unknown): value is AuditResourceType {
  return AUDIT_RESOURCE_TYPES.includes(value as AuditResourceType);
}

/**
 * The strict check of one metadata object for one type: no unknown key, every required key
 * present, every value of its kind, and the JSON within `MAX_AUDIT_METADATA_CHARS`. Returns a
 * fresh copy without `undefined` values. Throws `AuditError("invalid_event")` and never echoes
 * a value.
 */
export function validateAuditMetadata(
  type: AuditEventType,
  metadata: Readonly<Record<string, unknown>>,
): AuditMetadata {
  const schema = METADATA_SCHEMAS[type];
  const copy: Record<string, AuditMetadataValue> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) continue;
    const field = Object.hasOwn(schema, key) ? schema[key] : undefined;
    if (field === undefined || !fits(field.kind, value)) fail();
    copy[key] = value as AuditMetadataValue;
  }
  for (const [key, field] of Object.entries(schema)) {
    if (field.optional !== true && !Object.hasOwn(copy, key)) fail();
  }
  if (JSON.stringify(copy).length > MAX_AUDIT_METADATA_CHARS) fail();
  return copy;
}

/** Validates a whole event. Callers can cross a JS boundary, so every field is treated as unknown. */
export function validateNewAuditEvent(input: NewAuditEvent): NewAuditEvent & {
  readonly runId: string | null;
  readonly metadata: AuditMetadata;
} {
  const event = input as unknown as Readonly<Record<string, unknown>>;
  const { type, actor, resourceType, resourceId, runId, metadata } = event;
  if (!isAuditEventType(type) || !isAuditActor(actor) || !isAuditResourceType(resourceType)) fail();
  if (typeof resourceId !== "string" || !ID_PATTERN.test(resourceId)) fail();
  if (!resourceId.startsWith(RESOURCE_ID_PREFIX[resourceType])) fail();
  const run = runId === undefined || runId === null ? null : runId;
  if (
    run !== null &&
    (typeof run !== "string" || !run.startsWith("run_") || !ID_PATTERN.test(run))
  ) {
    fail();
  }
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) fail();
  return {
    type,
    actor,
    resourceType,
    resourceId,
    runId: run,
    metadata: validateAuditMetadata(type, metadata as Readonly<Record<string, unknown>>),
  };
}

/** Checks a stored or requested list query. Throws `AuditError("invalid_query")`. */
export function validateAuditQuery(query: AuditQuery): void {
  const bad = (): never => {
    throw new AuditError("invalid_query");
  };
  if (query.type !== undefined && !isAuditEventType(query.type)) bad();
  if (
    query.runId !== undefined &&
    !(query.runId.startsWith("run_") && ID_PATTERN.test(query.runId))
  ) {
    bad();
  }
  for (const bound of [query.from, query.to]) {
    if (bound !== undefined && !isIso(bound)) bad();
  }
  if (query.from !== undefined && query.to !== undefined && query.from > query.to) bad();
  if (
    query.limit !== undefined &&
    (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_AUDIT_LIST_LIMIT)
  ) {
    bad();
  }
  // Widened on purpose: the query may come from an untyped boundary.
  const order: string | undefined = query.order;
  if (order !== undefined && order !== "asc" && order !== "desc") bad();
}
