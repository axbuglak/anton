import {
  approvalDetailSchema,
  approvalListSchema,
  auditPageSchema,
  authStatusSchema,
  okResponseSchema,
  integrationToggleResponseSchema,
  pairResponseSchema,
  sessionListSchema,
  cancelRunResponseSchema,
  decideApprovalResponseSchema,
  conversationDtoSchema,
  deleteMemoryRecordResponseSchema,
  healthResponseSchema,
  integrationDetailSchema,
  integrationListSchema,
  jobActionResponseSchema,
  jobDetailDtoSchema,
  jobListSchema,
  scheduleActionResponseSchema,
  scheduleDtoSchema,
  scheduleListSchema,
  integrationPinResponseSchema,
  memoryRecordDtoSchema,
  markAllReadResponseSchema,
  markReadResponseSchema,
  memoryRecordPageSchema,
  notificationListSchema,
  memoryReindexResponseSchema,
  memorySearchResponseSchema,
  memoryStatusResponseSchema,
  messageDtoSchema,
  pageSchema,
  pushConfigSchema,
  pushSubscriptionResponseSchema,
  runDtoSchema,
  sendMessageResponseSchema,
} from "@anton/shared";
import type { AntonEvent } from "@anton/shared";
import {
  approvalActionPath,
  approvalPath,
  approvalsPath,
  auditPath,
  authLogoutPath,
  authPairPath,
  authSessionPath,
  authSessionsPath,
  authStatusPath,
  conversationPath,
  conversationsPath,
  healthPath,
  integrationPath,
  integrationPinActionPath,
  integrationToggleActionPath,
  integrationToolToggleActionPath,
  integrationsPath,
  jobActionPath,
  jobPath,
  jobsPath,
  scheduleActionPath,
  schedulePath,
  schedulesPath,
  memoryRecordActionPath,
  memoryRecordPath,
  memoryRecordsPath,
  memoryReindexPath,
  memorySearchPath,
  memoryStatusPath,
  messagesPath,
  notificationReadPath,
  notificationsPath,
  notificationsReadAllPath,
  pushConfigPath,
  pushSubscriptionPath,
  pushSubscriptionsPath,
  runCancelPath,
  runEventsPath,
  runPath,
} from "../paths.js";
import type { AuditPathQuery } from "../paths.js";
import {
  streamNotifications as readNotifications,
  streamRunEvents as readRunEvents,
} from "../sse/index.js";
import type {
  AuditListOptions,
  ApiClient,
  ClearTimer,
  ClientOptions,
  FetchLike,
  SetTimer,
  StreamOptions,
} from "../types.js";
import { InvalidArgumentError } from "./invalid-argument-error.js";
import { createRequester } from "./requester.js";

export { InvalidArgumentError } from "./invalid-argument-error.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const conversationPageSchema = pageSchema(conversationDtoSchema);
const messagePageSchema = pageSchema(messageDtoSchema);

// Looked up at call time and called as a plain function: a captured `globalThis.fetch`
// would bypass test stubs, and a fetch stored on an object throws "Illegal invocation".
function resolveFetch(custom: FetchLike | undefined): FetchLike {
  return (input, init) => (custom ?? globalThis.fetch)(input, init);
}

const defaultSetTimer: SetTimer = (callback, delayMs) => globalThis.setTimeout(callback, delayMs);
// Node returns an object and browsers a number; both are accepted by clearTimeout at runtime.
const defaultClearTimer: ClearTimer = (handle) => {
  globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
};

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

function resolveTimeoutMs(requestTimeoutMs: number | undefined): number {
  const timeoutMs = requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new InvalidArgumentError("requestTimeoutMs");
  }
  return timeoutMs;
}

// The server owns the text rules (trim, length); only a wrong type is rejected here.
function assertText(text: unknown): asserts text is string {
  if (typeof text !== "string") {
    throw new InvalidArgumentError("text");
  }
}

/** Framework-agnostic client for the Anton HTTP API. Calls reject with the typed errors in errors.ts. */
export function createApiClient(options: ClientOptions = {}): ApiClient {
  const fetch = resolveFetch(options.fetch);
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? "");
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const request = createRequester({
    baseUrl,
    fetch,
    setTimer,
    clearTimer,
    requestTimeoutMs: resolveTimeoutMs(options.requestTimeoutMs),
  });

  return {
    getHealth: (callOptions) =>
      request(() => ({
        method: "GET",
        path: healthPath(),
        schema: healthResponseSchema,
        signal: callOptions?.signal,
      })),

    listConversations: (listOptions) =>
      request(() => ({
        method: "GET",
        path: conversationsPath(listOptions),
        schema: conversationPageSchema,
        signal: listOptions?.signal,
      })),

    createConversation: (input, callOptions) =>
      request(() => ({
        method: "POST",
        path: conversationsPath(),
        body: input,
        schema: conversationDtoSchema,
        signal: callOptions?.signal,
      })),

    getConversation: (id, callOptions) =>
      request(() => ({
        method: "GET",
        path: conversationPath(id),
        schema: conversationDtoSchema,
        signal: callOptions?.signal,
      })),

    updateConversation: (id, patch, callOptions) =>
      request(() => ({
        method: "PATCH",
        path: conversationPath(id),
        body: patch,
        schema: conversationDtoSchema,
        signal: callOptions?.signal,
      })),

    listMessages: (conversationId, listOptions) =>
      request(() => ({
        method: "GET",
        path: messagesPath(conversationId, listOptions),
        schema: messagePageSchema,
        signal: listOptions?.signal,
      })),

    sendMessage: (conversationId, text, callOptions) =>
      request(() => {
        assertText(text);
        return {
          method: "POST",
          path: messagesPath(conversationId),
          body: { text },
          schema: sendMessageResponseSchema,
          signal: callOptions?.signal,
        };
      }),

    cancelRun: (runId, callOptions) =>
      request(() => ({
        method: "POST",
        path: runCancelPath(runId),
        schema: cancelRunResponseSchema,
        signal: callOptions?.signal,
      })),

    getRun: (runId, callOptions) =>
      request(() => ({
        method: "GET",
        path: runPath(runId),
        schema: runDtoSchema,
        signal: callOptions?.signal,
      })),

    searchMemory: (query, searchOptions) =>
      request(() => {
        if (typeof query !== "string") {
          throw new InvalidArgumentError("query");
        }
        return {
          method: "GET",
          path: memorySearchPath(query, searchOptions?.limit),
          schema: memorySearchResponseSchema,
          signal: searchOptions?.signal,
        };
      }),

    reindexMemory: (callOptions) =>
      request(() => ({
        method: "POST",
        path: memoryReindexPath(callOptions?.force === true),
        schema: memoryReindexResponseSchema,
        signal: callOptions?.signal,
      })),

    getMemoryStatus: (callOptions) =>
      request(() => ({
        method: "GET",
        path: memoryStatusPath(),
        schema: memoryStatusResponseSchema,
        signal: callOptions?.signal,
      })),

    listMemoryRecords: (listOptions) =>
      request(() => ({
        method: "GET",
        path: memoryRecordsPath(listOptions),
        schema: memoryRecordPageSchema,
        signal: listOptions?.signal,
      })),

    getMemoryRecord: (id, callOptions) =>
      request(() => ({
        method: "GET",
        path: memoryRecordPath(id),
        schema: memoryRecordDtoSchema,
        signal: callOptions?.signal,
      })),

    editMemoryRecord: (id, patch, callOptions) =>
      request(() => ({
        method: "PATCH",
        path: memoryRecordPath(id),
        body: patch,
        schema: memoryRecordDtoSchema,
        signal: callOptions?.signal,
      })),

    confirmMemoryRecord: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: memoryRecordActionPath(id, "confirm"),
        schema: memoryRecordDtoSchema,
        signal: callOptions?.signal,
      })),

    rejectMemoryRecord: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: memoryRecordActionPath(id, "reject"),
        schema: memoryRecordDtoSchema,
        signal: callOptions?.signal,
      })),

    deleteMemoryRecord: (id, callOptions) =>
      request(() => ({
        method: "DELETE",
        path: memoryRecordPath(id),
        schema: deleteMemoryRecordResponseSchema,
        signal: callOptions?.signal,
      })),

    getAuthStatus: (callOptions) =>
      request(() => ({
        method: "GET",
        path: authStatusPath(),
        schema: authStatusSchema,
        signal: callOptions?.signal,
      })),

    // The setup token goes in the body and is never stored by the client.
    pair: (input, callOptions) =>
      request(() => ({
        method: "POST",
        path: authPairPath(),
        body: input,
        schema: pairResponseSchema,
        signal: callOptions?.signal,
      })),

    listSessions: (callOptions) =>
      request(() => ({
        method: "GET",
        path: authSessionsPath(),
        schema: sessionListSchema,
        signal: callOptions?.signal,
      })),

    revokeSession: (sessionId, callOptions) =>
      request(() => ({
        method: "DELETE",
        path: authSessionPath(sessionId),
        schema: okResponseSchema,
        signal: callOptions?.signal,
      })),

    logout: (callOptions) =>
      request(() => ({
        method: "POST",
        path: authLogoutPath(),
        schema: okResponseSchema,
        signal: callOptions?.signal,
      })),

    listAudit: (callOptions) =>
      request(() => ({
        method: "GET",
        path: auditPath(withoutSignal(callOptions)),
        schema: auditPageSchema,
        signal: callOptions?.signal,
      })),

    listApprovals: (callOptions) =>
      request(() => ({
        method: "GET",
        path: approvalsPath(callOptions?.status),
        schema: approvalListSchema,
        signal: callOptions?.signal,
      })),

    getApproval: (id, callOptions) =>
      request(() => ({
        method: "GET",
        path: approvalPath(id),
        schema: approvalDetailSchema,
        signal: callOptions?.signal,
      })),

    approve: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: approvalActionPath(id, "approve"),
        body: { argumentsHash: callOptions.argumentsHash },
        schema: decideApprovalResponseSchema,
        signal: callOptions.signal,
      })),

    reject: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: approvalActionPath(id, "reject"),
        body: {},
        schema: decideApprovalResponseSchema,
        signal: callOptions?.signal,
      })),

    listIntegrations: (callOptions) =>
      request(() => ({
        method: "GET",
        path: integrationsPath(),
        schema: integrationListSchema,
        signal: callOptions?.signal,
      })),

    getIntegration: (id, callOptions) =>
      request(() => ({
        method: "GET",
        path: integrationPath(id),
        schema: integrationDetailSchema,
        signal: callOptions?.signal,
      })),

    setIntegrationEnabled: (id, enabled, callOptions) =>
      request(() => ({
        method: "POST",
        path: integrationToggleActionPath(id, enabled ? "enable" : "disable"),
        body: {},
        schema: integrationToggleResponseSchema,
        signal: callOptions?.signal,
      })),

    setIntegrationToolEnabled: (id, toolId, enabled, callOptions) =>
      request(() => ({
        method: "POST",
        path: integrationToolToggleActionPath(id, toolId, enabled ? "enable" : "disable"),
        body: {},
        schema: okResponseSchema,
        signal: callOptions?.signal,
      })),

    approveIntegrationPins: (id, decision, callOptions) =>
      request(() => ({
        method: "POST",
        path: integrationPinActionPath(id, "approve"),
        body: decision,
        schema: integrationPinResponseSchema,
        signal: callOptions?.signal,
      })),

    rejectIntegrationPins: (id, decision, callOptions) =>
      request(() => ({
        method: "POST",
        path: integrationPinActionPath(id, "reject"),
        body: decision,
        schema: integrationPinResponseSchema,
        signal: callOptions?.signal,
      })),

    revokeIntegrationPin: (id, toolName, callOptions) =>
      request(() => ({
        method: "POST",
        path: integrationPinActionPath(id, "revoke"),
        body: { toolName },
        schema: integrationPinResponseSchema,
        signal: callOptions?.signal,
      })),

    listJobs: (listOptions) =>
      request(() => ({
        method: "GET",
        path: jobsPath({
          status: listOptions?.status,
          type: listOptions?.type,
          limit: listOptions?.limit,
          before: listOptions?.before,
        }),
        schema: jobListSchema,
        signal: listOptions?.signal,
      })),

    getJob: (id, callOptions) =>
      request(() => ({
        method: "GET",
        path: jobPath(id),
        schema: jobDetailDtoSchema,
        signal: callOptions?.signal,
      })),

    cancelJob: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: jobActionPath(id, "cancel"),
        body: {},
        schema: jobActionResponseSchema,
        signal: callOptions?.signal,
      })),

    retryJob: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: jobActionPath(id, "retry"),
        body: {},
        schema: jobActionResponseSchema,
        signal: callOptions?.signal,
      })),

    listSchedules: (callOptions) =>
      request(() => ({
        method: "GET",
        path: schedulesPath(),
        schema: scheduleListSchema,
        signal: callOptions?.signal,
      })),

    getSchedule: (id, callOptions) =>
      request(() => ({
        method: "GET",
        path: schedulePath(id),
        schema: scheduleDtoSchema,
        signal: callOptions?.signal,
      })),

    pauseSchedule: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: scheduleActionPath(id, "pause"),
        body: {},
        schema: scheduleActionResponseSchema,
        signal: callOptions?.signal,
      })),

    resumeSchedule: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: scheduleActionPath(id, "resume"),
        body: {},
        schema: scheduleActionResponseSchema,
        signal: callOptions?.signal,
      })),

    listNotifications: (listOptions) =>
      request(() => ({
        method: "GET",
        path: notificationsPath({
          unread: listOptions?.unread,
          limit: listOptions?.limit,
          before: listOptions?.before,
        }),
        schema: notificationListSchema,
        signal: listOptions?.signal,
      })),

    markNotificationRead: (id, callOptions) =>
      request(() => ({
        method: "POST",
        path: notificationReadPath(id),
        schema: markReadResponseSchema,
        signal: callOptions?.signal,
      })),

    markAllNotificationsRead: (callOptions) =>
      request(() => ({
        method: "POST",
        path: notificationsReadAllPath(),
        schema: markAllReadResponseSchema,
        signal: callOptions?.signal,
      })),

    getPushConfig: (callOptions) =>
      request(() => ({
        method: "GET",
        path: pushConfigPath(),
        schema: pushConfigSchema,
        signal: callOptions?.signal,
      })),

    registerPushSubscription: (input, callOptions) =>
      request(() => ({
        method: "POST",
        path: pushSubscriptionsPath(),
        body: input,
        schema: pushSubscriptionResponseSchema,
        signal: callOptions?.signal,
      })),

    removePushSubscription: (id, callOptions) =>
      request(() => ({
        method: "DELETE",
        path: pushSubscriptionPath(id),
        schema: okResponseSchema,
        signal: callOptions?.signal,
      })),

    streamNotifications: (streamOptions) =>
      readNotifications(
        { baseUrl, fetch, random: options.random ?? Math.random, setTimer, clearTimer },
        streamOptions,
      ),

    // Throws InvalidArgumentError synchronously for a malformed id, before a generator exists.
    streamRunEvents: (
      runId,
      streamOptions?: StreamOptions,
    ): AsyncGenerator<AntonEvent, void, void> => {
      runEventsPath(runId);
      return readRunEvents(
        { baseUrl, fetch, random: options.random ?? Math.random, setTimer, clearTimer },
        runId,
        streamOptions,
      );
    },
  };
}

function withoutSignal(options: AuditListOptions | undefined): AuditPathQuery {
  if (options === undefined) return {};
  // Pick the path fields only, so the abort signal never reaches the URL.
  const { runId, type, from, to, limit, order, cursor } = options;
  return {
    ...(runId !== undefined && { runId }),
    ...(type !== undefined && { type }),
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
    ...(limit !== undefined && { limit }),
    ...(order !== undefined && { order }),
    ...(cursor !== undefined && { cursor }),
  };
}
