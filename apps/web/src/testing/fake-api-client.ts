import type { ApiClient, CallOptions } from "@anton/api-client";
import type { HealthResponse } from "@anton/shared";

const HEALTHY: HealthResponse = { status: "ok", version: "test", uptimeSeconds: 1 };

type GetHealth = (options?: CallOptions) => Promise<HealthResponse>;

/**
 * Only `getHealth` is wired. Any other call fails loudly, so a test never hits the network.
 * `overrides` replaces single methods (after `getHealth`), so a test wires exactly what it uses.
 */
export function createFakeApiClient(
  getHealth: GetHealth = () => Promise.resolve(HEALTHY),
  overrides: Partial<ApiClient> = {},
): ApiClient {
  const unexpected = (name: string) => () => {
    throw new Error(`Unexpected call to ${name} in a test`);
  };
  return {
    getHealth,
    // Local development shape: no login screen. A test of the login flow overrides it.
    getAuthStatus: () =>
      Promise.resolve({ mode: "localhost-dev", paired: false, authenticated: true }),
    pair: unexpected("pair"),
    listSessions: unexpected("listSessions"),
    revokeSession: unexpected("revokeSession"),
    logout: unexpected("logout"),
    listConversations: unexpected("listConversations"),
    createConversation: unexpected("createConversation"),
    getConversation: unexpected("getConversation"),
    updateConversation: unexpected("updateConversation"),
    listMessages: unexpected("listMessages"),
    sendMessage: unexpected("sendMessage"),
    cancelRun: unexpected("cancelRun"),
    // Sources under an answer are optional chrome: by default there is none, so chat tests that
    // never mention them keep working. A test of the chips overrides it.
    getRun: () => Promise.reject(new Error("getRun is not scripted in this test")),
    getPushConfig: () => Promise.resolve({ enabled: false }),
    registerPushSubscription: unexpected("registerPushSubscription"),
    removePushSubscription: unexpected("removePushSubscription"),
    searchMemory: unexpected("searchMemory"),
    reindexMemory: unexpected("reindexMemory"),
    getMemoryStatus: unexpected("getMemoryStatus"),
    listMemoryRecords: unexpected("listMemoryRecords"),
    getMemoryRecord: unexpected("getMemoryRecord"),
    editMemoryRecord: unexpected("editMemoryRecord"),
    confirmMemoryRecord: unexpected("confirmMemoryRecord"),
    rejectMemoryRecord: unexpected("rejectMemoryRecord"),
    deleteMemoryRecord: unexpected("deleteMemoryRecord"),
    // The shell polls the pending list on every page: by default nothing is waiting.
    listAudit: () => Promise.resolve({ items: [], hasMore: false, nextCursor: null }),
    listApprovals: () => Promise.resolve({ items: [], hasMore: false }),
    getApproval: unexpected("getApproval"),
    approve: unexpected("approve"),
    reject: unexpected("reject"),
    listIntegrations: unexpected("listIntegrations"),
    getIntegration: unexpected("getIntegration"),
    setIntegrationEnabled: unexpected("setIntegrationEnabled"),
    setIntegrationToolEnabled: unexpected("setIntegrationToolEnabled"),
    approveIntegrationPins: unexpected("approveIntegrationPins"),
    rejectIntegrationPins: unexpected("rejectIntegrationPins"),
    revokeIntegrationPin: unexpected("revokeIntegrationPin"),
    listJobs: unexpected("listJobs"),
    getJob: unexpected("getJob"),
    cancelJob: unexpected("cancelJob"),
    retryJob: unexpected("retryJob"),
    listSchedules: unexpected("listSchedules"),
    getSchedule: unexpected("getSchedule"),
    pauseSchedule: unexpected("pauseSchedule"),
    resumeSchedule: unexpected("resumeSchedule"),
    // The shell lists notifications and opens their stream on every page: by default none.
    listNotifications: () => Promise.resolve({ items: [], unreadCount: 0, hasMore: false }),
    markNotificationRead: unexpected("markNotificationRead"),
    markAllNotificationsRead: unexpected("markAllNotificationsRead"),
    streamNotifications: (options) => idleNotificationStream(options?.signal),
    streamRunEvents: unexpected("streamRunEvents"),
    ...overrides,
  };
}

/** A stream that never yields and ends (rejecting like the real one) when its signal aborts. */
// eslint-disable-next-line require-yield
async function* idleNotificationStream(signal: AbortSignal | undefined): AsyncGenerator<never> {
  await new Promise<void>((_resolve, reject) => {
    if (signal?.aborted === true) reject(new Error("aborted"));
    signal?.addEventListener("abort", () => {
      reject(new Error("aborted"));
    });
  });
}
