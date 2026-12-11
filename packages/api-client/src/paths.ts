import {
  approvalIdSchema,
  integrationIdSchema,
  jobIdSchema,
  scheduleIdSchema,
  integrationToolIdSchema,
  notificationIdSchema,
  pushSubscriptionIdSchema,
  conversationIdSchema,
  memoryIdSchema,
  runIdSchema,
  sessionIdSchema,
} from "@anton/shared";
import { InvalidArgumentError } from "./http/invalid-argument-error.js";

const API_PREFIX = "/api/v1";

interface IdSchema {
  safeParse(value: unknown): { readonly success: boolean };
}

export interface ListQueryParams {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

// Ids are validated here, before any request, so a value such as "../x" can never reach a URL.
function pathSegment(schema: IdSchema, argument: string, value: string): string {
  if (typeof value !== "string" || !schema.safeParse(value).success) {
    throw new InvalidArgumentError(argument);
  }
  return encodeURIComponent(value);
}

function withQuery(path: string, { limit, cursor }: ListQueryParams): string {
  const query = new URLSearchParams();
  if (limit !== undefined) {
    query.set("limit", String(limit));
  }
  if (cursor !== undefined) {
    query.set("cursor", cursor);
  }
  const serialized = query.toString();
  return serialized === "" ? path : `${path}?${serialized}`;
}

export function authStatusPath(): string {
  return `${API_PREFIX}/auth/status`;
}

export function authPairPath(): string {
  return `${API_PREFIX}/auth/pair`;
}

export function authLogoutPath(): string {
  return `${API_PREFIX}/auth/logout`;
}

export function authSessionsPath(): string {
  return `${API_PREFIX}/auth/sessions`;
}

export function authSessionPath(sessionId: string): string {
  return `${authSessionsPath()}/${pathSegment(sessionIdSchema, "sessionId", sessionId)}`;
}

export function healthPath(): string {
  return `${API_PREFIX}/health`;
}

export function conversationsPath(query: ListQueryParams = {}): string {
  return withQuery(`${API_PREFIX}/conversations`, query);
}

export function conversationPath(conversationId: string): string {
  return `${API_PREFIX}/conversations/${pathSegment(conversationIdSchema, "conversationId", conversationId)}`;
}

export function messagesPath(conversationId: string, query: ListQueryParams = {}): string {
  return withQuery(`${conversationPath(conversationId)}/messages`, query);
}

export function memoryReindexPath(force = false): string {
  return force ? `${API_PREFIX}/memory/reindex?force=true` : `${API_PREFIX}/memory/reindex`;
}

export function memoryStatusPath(): string {
  return `${API_PREFIX}/memory/status`;
}

export function memorySearchPath(query: string, limit?: number): string {
  const params = new URLSearchParams({ q: query });
  if (limit !== undefined) {
    params.set("limit", String(limit));
  }
  return `${API_PREFIX}/memory/search?${params.toString()}`;
}

export function runPath(runId: string): string {
  return `${API_PREFIX}/runs/${pathSegment(runIdSchema, "runId", runId)}`;
}

export function runCancelPath(runId: string): string {
  return `${API_PREFIX}/runs/${pathSegment(runIdSchema, "runId", runId)}/cancel`;
}

export function runEventsPath(runId: string): string {
  return `${API_PREFIX}/runs/${pathSegment(runIdSchema, "runId", runId)}/events`;
}

export interface MemoryRecordListParams extends ListQueryParams {
  readonly status?: string | undefined;
  readonly category?: string | undefined;
}

export function memoryRecordsPath(query: MemoryRecordListParams = {}): string {
  const params = new URLSearchParams();
  if (query.status !== undefined) params.set("status", query.status);
  if (query.category !== undefined) params.set("category", query.category);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  const serialized = params.toString();
  const base = `${API_PREFIX}/memories`;
  return serialized === "" ? base : `${base}?${serialized}`;
}

export function memoryRecordPath(id: string): string {
  return `${API_PREFIX}/memories/${pathSegment(memoryIdSchema, "id", id)}`;
}

export function memoryRecordActionPath(id: string, action: "confirm" | "reject"): string {
  return `${memoryRecordPath(id)}/${action}`;
}

export function approvalsPath(status?: string): string {
  const base = `${API_PREFIX}/approvals`;
  return status === undefined ? base : `${base}?${new URLSearchParams({ status }).toString()}`;
}

export function approvalPath(id: string): string {
  return `${API_PREFIX}/approvals/${pathSegment(approvalIdSchema, "id", id)}`;
}

export function approvalActionPath(id: string, action: "approve" | "reject"): string {
  return `${approvalPath(id)}/${action}`;
}

export interface AuditPathQuery {
  readonly runId?: string;
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
  readonly cursor?: string;
}

/** Only the keys that are set go on the URL, URL-encoded. The server validates the values. */
export function auditPath(query: AuditPathQuery = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? `${API_PREFIX}/audit` : `${API_PREFIX}/audit?${text}`;
}

export interface NotificationPathQuery {
  readonly unread?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly before?: number | undefined;
}

export function notificationsPath(query: NotificationPathQuery = {}): string {
  const params = new URLSearchParams();
  if (query.unread === true) params.set("unread", "true");
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.before !== undefined) params.set("before", String(query.before));
  const serialized = params.toString();
  const base = `${API_PREFIX}/notifications`;
  return serialized === "" ? base : `${base}?${serialized}`;
}

export function notificationsReadAllPath(): string {
  return `${API_PREFIX}/notifications/read-all`;
}

export function notificationReadPath(id: string): string {
  return `${API_PREFIX}/notifications/${pathSegment(notificationIdSchema, "id", id)}/read`;
}

export function notificationStreamPath(): string {
  return `${API_PREFIX}/notifications/stream`;
}

export function pushConfigPath(): string {
  return `${API_PREFIX}/push/config`;
}

export function pushSubscriptionsPath(): string {
  return `${API_PREFIX}/push/subscriptions`;
}

export function pushSubscriptionPath(id: string): string {
  return `${pushSubscriptionsPath()}/${pathSegment(pushSubscriptionIdSchema, "id", id)}`;
}

export function integrationsPath(): string {
  return `${API_PREFIX}/integrations`;
}

export function integrationPath(id: string): string {
  return `${integrationsPath()}/${pathSegment(integrationIdSchema, "id", id)}`;
}

export function integrationToggleActionPath(id: string, action: "enable" | "disable"): string {
  return `${integrationPath(id)}/${action}`;
}

export function integrationToolToggleActionPath(
  id: string,
  toolId: string,
  action: "enable" | "disable",
): string {
  const tool = pathSegment(integrationToolIdSchema, "toolId", toolId);
  return `${integrationPath(id)}/tools/${tool}/${action}`;
}

export function integrationPinActionPath(
  id: string,
  action: "approve" | "reject" | "revoke",
): string {
  return `${integrationPath(id)}/pins/${action}`;
}

export interface JobsPathQuery {
  readonly status?: readonly string[] | undefined;
  readonly type?: string | undefined;
  readonly limit?: number | undefined;
  readonly before?: string | undefined;
}

export function jobsPath(query: JobsPathQuery = {}): string {
  const params = new URLSearchParams();
  if (query.status !== undefined && query.status.length > 0) {
    params.set("status", query.status.join(","));
  }
  if (query.type !== undefined) params.set("type", query.type);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.before !== undefined) params.set("before", query.before);
  const serialized = params.toString();
  const base = `${API_PREFIX}/jobs`;
  return serialized === "" ? base : `${base}?${serialized}`;
}

export function jobPath(id: string): string {
  return `${API_PREFIX}/jobs/${pathSegment(jobIdSchema, "id", id)}`;
}

export function jobActionPath(id: string, action: "cancel" | "retry"): string {
  return `${jobPath(id)}/${action}`;
}

export function schedulesPath(): string {
  return `${API_PREFIX}/schedules`;
}

export function schedulePath(id: string): string {
  return `${schedulesPath()}/${pathSegment(scheduleIdSchema, "id", id)}`;
}

export function scheduleActionPath(id: string, action: "pause" | "resume"): string {
  return `${schedulePath(id)}/${action}`;
}
