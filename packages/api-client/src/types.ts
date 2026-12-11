import type {
  AntonEvent,
  ApprovalDetail,
  AuditPageDto,
  AuthStatus,
  IntegrationDetail,
  JobActionResponse,
  JobDetailDto,
  JobList,
  ScheduleActionResponse,
  ScheduleDto,
  ScheduleList,
  IntegrationList,
  IntegrationPinDecisionRequest,
  IntegrationPinResponse,
  OkResponse,
  IntegrationToggleResponse,
  PairRequest,
  PairResponse,
  SessionList,
  ApprovalList,
  ApprovalDto,
  DecideApprovalResponse,
  CancelRunResponse,
  DeleteMemoryRecordResponse,
  ConversationDto,
  CreateConversationRequest,
  HealthResponse,
  MemoryRecordDto,
  MemoryRecordEditRequest,
  MemoryRecordPage,
  MemoryReindexResponse,
  MemorySearchResponse,
  MemoryStatusResponse,
  MarkAllReadResponse,
  MarkReadResponse,
  NotificationList,
  PushConfig,
  PushSubscriptionRequest,
  PushSubscriptionResponse,
  NotificationStreamEvent,
  MessageDto,
  Page,
  RunDto,
  SendMessageResponse,
  UpdateConversationRequest,
} from "@anton/shared";

export type FetchLike = typeof globalThis.fetch;

/** Handle returned by `SetTimer`. Opaque so both browser and Node timers fit. */
export type TimerHandle = unknown;
export type SetTimer = (callback: () => void, delayMs: number) => TimerHandle;
export type ClearTimer = (handle: TimerHandle) => void;

export interface ClientOptions {
  /** Origin and path prefix of the backend. Empty means same-origin relative URLs. */
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  /** Per-request deadline for non-streaming calls. Default 15,000 ms. */
  readonly requestTimeoutMs?: number;
  /** Source of jitter for reconnect delays, in [0, 1). Default `Math.random`. */
  readonly random?: () => number;
  readonly setTimer?: SetTimer;
  readonly clearTimer?: ClearTimer;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
}

export interface ListOptions extends CallOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface MemorySearchOptions extends CallOptions {
  readonly limit?: number;
}

export interface ReindexOptions extends CallOptions {
  /** Re-reads every note and lets an emptied vault empty the index. Off by default. */
  readonly force?: boolean;
}

export interface MemoryRecordListOptions extends ListOptions {
  readonly status?: "pending_review" | "confirmed" | "rejected";
  readonly category?: "semantic" | "episodic";
}

export interface AuditListOptions extends CallOptions {
  readonly runId?: string;
  readonly type?: string;
  /** Inclusive UTC ISO bounds. */
  readonly from?: string;
  readonly to?: string;
  /** 1 to 200. */
  readonly limit?: number;
  /** Oldest first by default (a run's timeline). */
  readonly order?: "asc" | "desc";
  readonly cursor?: string;
}

export interface ApprovalListOptions extends CallOptions {
  /** Default `pending`. */
  readonly status?: ApprovalDto["status"];
}

export interface JobListOptions extends CallOptions {
  readonly status?: readonly string[];
  readonly type?: string;
  /** 1 to 100. */
  readonly limit?: number;
  /** The `nextBefore` of the previous page. */
  readonly before?: string;
}

export interface NotificationListOptions extends CallOptions {
  readonly unread?: boolean;
  /** 1 to 100. */
  readonly limit?: number;
  /** The `seq` of the oldest notification already shown: asks for older ones. */
  readonly before?: number;
}

export interface NotificationStreamOptions {
  readonly signal?: AbortSignal;
  readonly onReconnect?: (info: { readonly attempt: number; readonly delayMs: number }) => void;
}

export interface ApproveOptions extends CallOptions {
  /** The hash the user saw. The server refuses the decision when it differs. */
  readonly argumentsHash: string;
}

export interface ReconnectInfo {
  readonly attempt: number;
  readonly delayMs: number;
  readonly lastSeq: number;
}

export interface StreamOptions {
  /**
   * Resume after this `seq`. Sent as `Last-Event-ID`. Default 0 (from the start). Pass the last
   * `seq` received: never a terminal one, since a terminal event ends the stream. Past the
   * terminal `seq` of a finished run the stream retries until `StreamAbandonedError`. At most
   * 999,999,999,999,999 (the server reads 15 digits).
   */
  readonly afterSeq?: number;
  readonly signal?: AbortSignal;
  readonly onReconnect?: (info: ReconnectInfo) => void;
}

export interface ApiClient {
  getHealth(options?: CallOptions): Promise<HealthResponse>;
  /** Public. In `localhost-dev` it reports `authenticated: true` and the UI shows no login. */
  getAuthStatus(options?: CallOptions): Promise<AuthStatus>;
  /** Exchanges the one-time setup token for a session cookie. The token is never stored. */
  pair(input: PairRequest, options?: CallOptions): Promise<PairResponse>;
  listSessions(options?: CallOptions): Promise<SessionList>;
  revokeSession(sessionId: string, options?: CallOptions): Promise<OkResponse>;
  logout(options?: CallOptions): Promise<OkResponse>;
  listConversations(options?: ListOptions): Promise<Page<ConversationDto>>;
  createConversation(
    input?: CreateConversationRequest,
    options?: CallOptions,
  ): Promise<ConversationDto>;
  getConversation(id: string, options?: CallOptions): Promise<ConversationDto>;
  updateConversation(
    id: string,
    patch: UpdateConversationRequest,
    options?: CallOptions,
  ): Promise<ConversationDto>;
  listMessages(conversationId: string, options?: ListOptions): Promise<Page<MessageDto>>;
  sendMessage(
    conversationId: string,
    text: string,
    options?: CallOptions,
  ): Promise<SendMessageResponse>;
  cancelRun(runId: string, options?: CallOptions): Promise<CancelRunResponse>;
  /** The durable state of a run. `sources` are ids and paths only, never text. */
  getRun(runId: string, options?: CallOptions): Promise<RunDto>;
  /** Hits hold untrusted note text: show it as plain text only. */
  searchMemory(query: string, options?: MemorySearchOptions): Promise<MemorySearchResponse>;
  reindexMemory(options?: ReindexOptions): Promise<MemoryReindexResponse>;
  /** Counts, times and fixed codes only. */
  getMemoryStatus(options?: CallOptions): Promise<MemoryStatusResponse>;
  /** Rejected memories are hidden unless `status: "rejected"` is asked for. Content is untrusted text: show it as plain text. */
  listMemoryRecords(options?: MemoryRecordListOptions): Promise<MemoryRecordPage>;
  getMemoryRecord(id: string, options?: CallOptions): Promise<MemoryRecordDto>;
  editMemoryRecord(
    id: string,
    patch: MemoryRecordEditRequest,
    options?: CallOptions,
  ): Promise<MemoryRecordDto>;
  confirmMemoryRecord(id: string, options?: CallOptions): Promise<MemoryRecordDto>;
  rejectMemoryRecord(id: string, options?: CallOptions): Promise<MemoryRecordDto>;
  deleteMemoryRecord(id: string, options?: CallOptions): Promise<DeleteMemoryRecordResponse>;
  /** Ids, server summaries and times only: never the arguments. */
  /** The audit trail, read-only. Ids, hashes, statuses and reason codes only: still show as plain text. */
  listAudit(options?: AuditListOptions): Promise<AuditPageDto>;
  listApprovals(options?: ApprovalListOptions): Promise<ApprovalList>;
  /** The exact arguments, plain text, for a pending approval only. Summary and arguments are untrusted. */
  getApproval(id: string, options?: CallOptions): Promise<ApprovalDetail>;
  /** Rejects with `ApiError` (409 `approval_stale`, `approval_expired`, `approval_hash_mismatch`, `approval_not_reviewable`). */
  approve(id: string, options: ApproveOptions): Promise<DecideApprovalResponse>;
  reject(id: string, options?: CallOptions): Promise<DecideApprovalResponse>;
  /** Every integration with status and health. No tool descriptions: the server never sends them. */
  listIntegrations(options?: CallOptions): Promise<IntegrationList>;
  /** Tools and, for an MCP server with a pin, the review view (names, hashes, closed codes). */
  getIntegration(id: string, options?: CallOptions): Promise<IntegrationDetail>;
  /** Rejects with `ApiError` 409 `integration_config_disabled` for a server the config leaves off. */
  setIntegrationEnabled(
    id: string,
    enabled: boolean,
    options?: CallOptions,
  ): Promise<IntegrationToggleResponse>;
  setIntegrationToolEnabled(
    id: string,
    toolId: string,
    enabled: boolean,
    options?: CallOptions,
  ): Promise<OkResponse>;
  /** Rejects with `ApiError` 409 `integration_stale_review` when the echoed hashes are out of date. */
  approveIntegrationPins(
    id: string,
    decision: IntegrationPinDecisionRequest,
    options?: CallOptions,
  ): Promise<IntegrationPinResponse>;
  rejectIntegrationPins(
    id: string,
    decision: IntegrationPinDecisionRequest,
    options?: CallOptions,
  ): Promise<IntegrationPinResponse>;
  /** Withdraws trust from one tool. Needs no hash. */
  revokeIntegrationPin(
    id: string,
    toolName: string,
    options?: CallOptions,
  ): Promise<IntegrationPinResponse>;
  /** Jobs for the Tasks view: DTOs without payload, key or message. */
  listJobs(options?: JobListOptions): Promise<JobList>;
  getJob(id: string, options?: CallOptions): Promise<JobDetailDto>;
  /** Rejects with `ApiError` 409 `job_already_final` or `job_not_cancellable`. */
  cancelJob(id: string, options?: CallOptions): Promise<JobActionResponse>;
  /** Rejects with `ApiError` 409 `job_not_failed`, `job_not_retryable` or `job_retry_limit`. */
  retryJob(id: string, options?: CallOptions): Promise<JobActionResponse>;
  listSchedules(options?: CallOptions): Promise<ScheduleList>;
  getSchedule(id: string, options?: CallOptions): Promise<ScheduleDto>;
  pauseSchedule(id: string, options?: CallOptions): Promise<ScheduleActionResponse>;
  /** Rejects with `ApiError` 409 `schedule_limit_reached` or `schedule_nothing_to_resume`. */
  resumeSchedule(id: string, options?: CallOptions): Promise<ScheduleActionResponse>;
  /** Newest first. `unreadCount` is the total, whatever the filter. Text is plain text only. */
  listNotifications(options?: NotificationListOptions): Promise<NotificationList>;
  markNotificationRead(id: string, options?: CallOptions): Promise<MarkReadResponse>;
  markAllNotificationsRead(options?: CallOptions): Promise<MarkAllReadResponse>;
  /** Web Push (P9-03): whether the server can push, and its public VAPID key. */
  getPushConfig(options?: CallOptions): Promise<PushConfig>;
  registerPushSubscription(
    input: PushSubscriptionRequest,
    options?: CallOptions,
  ): Promise<PushSubscriptionResponse>;
  removePushSubscription(id: string, options?: CallOptions): Promise<OkResponse>;
  /**
   * Live notifications. Reconnects with backoff when the connection drops or goes idle, and
   * never ends by itself: stop it with `signal`. There is no replay, so list again after a
   * `onReconnect` to catch up.
   */
  streamNotifications(
    options?: NotificationStreamOptions,
  ): AsyncGenerator<NotificationStreamEvent, void, void>;
  streamRunEvents(runId: string, options?: StreamOptions): AsyncGenerator<AntonEvent, void, void>;
}
