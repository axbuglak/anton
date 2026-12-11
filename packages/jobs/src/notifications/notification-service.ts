import { createHash } from "node:crypto";
import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  NOTIFICATION_KINDS,
  cleanNotificationLink,
  cleanNotificationText,
  safeNotificationLabel,
  type Clock,
  type IdGenerator,
  type Notification,
  type NotificationKind,
} from "@anton/domain";
import type { NotificationChannel } from "./channel.js";
import { isQuietAt, type QuietHours } from "./quiet-hours.js";
import type { NotificationPage, NotificationStore } from "./notification-store.js";

export const DEFAULT_RATE_LIMIT_MAX = 10;
/** A waiting approval must not be silently dropped: its cap is far above any real use. */
export const APPROVAL_RATE_LIMIT_MAX = 200;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const FALLBACK_TITLE = "Notification";

/**
 * What a caller may state. Callers pass ids and short labels they wrote themselves, never message
 * text, tool arguments, results or job payloads. The service cleans and caps every field anyway,
 * but a cap cannot tell a secret from a label: that is the caller's rule (ADR-0054).
 */
export interface NotifyInput {
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body?: string;
  /** An in-app path such as `/approvals`. Anything else is dropped. */
  readonly link?: string | null;
}

export type NotifyOutcome = "created" | "collapsed" | "rate_limited" | "failed";

/** What went wrong in a channel, as a closed class name only: an error message is never read. */
export interface ChannelFailure {
  readonly channelId: string;
  readonly errorClass: string;
}

export interface NotificationServiceOptions {
  readonly store: NotificationStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly channels: readonly NotificationChannel[];
  /** Unset: no quiet hours. */
  readonly quietHours?: QuietHours;
  /** New notifications of one kind per window. Collapsed repeats do not count. */
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
  /** Told about a rate-limited notification: kind only, nothing else. */
  readonly onRateLimited?: (kind: NotificationKind) => void;
  readonly onChannelFailure?: (failure: ChannelFailure) => void;
  /** Told when storage itself failed (then there is no record to keep). */
  readonly onStoreFailure?: () => void;
}

export interface NotificationService {
  /**
   * A reminder fired. P7-02's `ReminderNotifier` adapter passes ONLY the schedule id (never the
   * user-authored message, which is private text): the body says "A reminder fired" plus the id,
   * and the detail stays behind the link. An id that is not label-shaped is stored as `unknown`.
   */
  notifyReminder(scheduleId: string, link?: string | null): NotifyOutcome;
  /** A job ran out of attempts. Ids and the job type only. */
  notifyJobFailed(info: {
    readonly jobId: string;
    readonly type: string;
    readonly attempts: number;
  }): NotifyOutcome;
  /** An approval is waiting. Never the summary: the detail stays behind the link. */
  notifyApprovalNeeded(info: {
    readonly approvalId: string;
    readonly toolId: string;
  }): NotifyOutcome;
  /** An integration is unhealthy. The integration name and a closed code only. */
  notifyIntegrationError(info: {
    readonly integration: string;
    readonly code: string;
  }): NotifyOutcome;
  /**
   * A rule the USER wrote fired (P7-08). Fixed text with the integration, the rule id and the
   * entity id as labels. Nothing the source said ever goes in. Stored under the existing
   * `integration_error` kind: the kind list is closed by a SQL CHECK and a new kind would need a
   * migration; the title tells the two apart.
   */
  notifyIntegrationRule(info: {
    readonly integration: string;
    readonly ruleId: string;
    readonly entityId: string;
  }): NotifyOutcome;
  list(query: {
    readonly unreadOnly?: boolean;
    readonly limit: number;
    readonly beforeSeq?: number;
  }): NotificationPage;
  unreadCount(): number;
  markRead(id: string): Notification | null;
  markAllRead(): number;
  /** Deletes read notifications older than `days`. Unread ones are kept. */
  pruneRead(days: number): number;
}

function fingerprintOf(kind: string, title: string, body: string, link: string | null): string {
  return createHash("sha256")
    .update(JSON.stringify([kind, title, body, link]))
    .digest("hex");
}

function errorClassOf(error: unknown): string {
  return error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name) ? error.name : "Error";
}

/** The public factory: only the typed helpers, so no caller can pass free text (ADR-0054). */
export function createNotificationService(
  options: NotificationServiceOptions,
): NotificationService {
  const raw = createRawNotificationService(options);
  // Explicit members: the raw `notify` is left out, so it cannot be reached through the object.
  return {
    notifyReminder: (id, link) => raw.notifyReminder(id, link),
    notifyJobFailed: (info) => raw.notifyJobFailed(info),
    notifyApprovalNeeded: (info) => raw.notifyApprovalNeeded(info),
    notifyIntegrationError: (info) => raw.notifyIntegrationError(info),
    notifyIntegrationRule: (info) => raw.notifyIntegrationRule(info),
    list: (query) => raw.list(query),
    unreadCount: () => raw.unreadCount(),
    markRead: (id) => raw.markRead(id),
    markAllRead: () => raw.markAllRead(),
    pruneRead: (days) => raw.pruneRead(days),
  };
}

/** Internal (not exported from the package index): keeps raw `notify` for the service's own tests. */
export function createRawNotificationService(
  options: NotificationServiceOptions,
): NotificationService & { notify(input: NotifyInput): NotifyOutcome } {
  const { store, clock, ids, channels } = options;
  const rateMax = options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX;
  const maxFor = (kind: NotificationKind): number =>
    kind === "approval_needed" ? Math.max(rateMax, APPROVAL_RATE_LIMIT_MAX) : rateMax;
  const rateWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;

  function reportChannelFailure(channelId: string, error: unknown): void {
    try {
      options.onChannelFailure?.({ channelId, errorClass: errorClassOf(error) });
    } catch {
      // A broken reporter must not turn a delivery problem into a crash.
    }
  }

  function deliver(
    notification: Notification,
    change: "created" | "updated",
    quiet: boolean,
  ): void {
    for (const channel of channels) {
      // A repeat only refreshes what is already on screen. A person is interrupted once, and
      // never during quiet hours: the record is in the list for when they look.
      if (channel.interruptive && (change === "updated" || quiet)) continue;
      try {
        const result = channel.deliver(notification, change);
        if (result instanceof Promise) {
          result.catch((error: unknown) => {
            reportChannelFailure(channel.id, error);
          });
        }
      } catch (error) {
        reportChannelFailure(channel.id, error);
      }
    }
  }

  function notify(input: NotifyInput): NotifyOutcome {
    if (!NOTIFICATION_KINDS.includes(input.kind)) return "failed";
    const now = clock.now();
    const nowIso = now.toISOString();
    const title =
      cleanNotificationText(input.title, MAX_NOTIFICATION_TITLE_CHARS) || FALLBACK_TITLE;
    const body = cleanNotificationText(input.body ?? "", MAX_NOTIFICATION_BODY_CHARS);
    const link = cleanNotificationLink(input.link);
    let outcome;
    try {
      outcome = store.record(
        {
          id: ids.next("ntf"),
          kind: input.kind,
          title,
          body,
          link,
          fingerprint: fingerprintOf(input.kind, title, body, link),
          now: nowIso,
        },
        { max: maxFor(input.kind), sinceIso: new Date(now.getTime() - rateWindowMs).toISOString() },
      );
    } catch {
      options.onStoreFailure?.();
      return "failed";
    }
    if (outcome.status === "rate_limited") {
      options.onRateLimited?.(input.kind);
      return "rate_limited";
    }
    // The record is stored before any channel runs, so a channel failure never loses it.
    deliver(
      outcome.notification,
      outcome.status === "created" ? "created" : "updated",
      isQuietAt(now, options.quietHours),
    );
    return outcome.status;
  }

  return {
    notify,
    notifyReminder: (scheduleId, link = null) =>
      notify({
        kind: "reminder",
        title: "Reminder",
        body: `A reminder fired (${safeNotificationLabel(scheduleId)}).`,
        link,
      }),
    notifyJobFailed: ({ jobId, type, attempts }) =>
      notify({
        kind: "job_failed",
        title: "A background job failed",
        body: `Job ${safeNotificationLabel(type)} (${safeNotificationLabel(jobId)}) failed after ${String(Math.max(0, Math.trunc(attempts)))} attempts.`,
        // The Tasks view (P7-09) shows the closed error code and offers Retry.
        link: "/tasks",
      }),
    notifyApprovalNeeded: ({ approvalId, toolId }) =>
      notify({
        kind: "approval_needed",
        title: "Approval needed",
        body: `Tool ${safeNotificationLabel(toolId)} is waiting for your decision (${safeNotificationLabel(approvalId)}).`,
        link: "/approvals",
      }),
    notifyIntegrationError: ({ integration, code }) =>
      notify({
        kind: "integration_error",
        title: "An integration has a problem",
        body: `Integration ${safeNotificationLabel(integration)} reported ${safeNotificationLabel(code)}.`,
        link: "/integrations",
      }),
    notifyIntegrationRule: ({ integration, ruleId, entityId }) =>
      notify({
        kind: "integration_error",
        title: "An integration rule fired",
        body: `Rule ${safeNotificationLabel(ruleId)} of ${safeNotificationLabel(integration)} matched ${safeNotificationLabel(entityId)}.`,
      }),
    list: (query) => store.list(query),
    unreadCount: () => store.unreadCount(),
    markRead: (id) => store.markRead(id, clock.now().toISOString()),
    markAllRead: () => store.markAllRead(clock.now().toISOString()),
    pruneRead: (days) =>
      store.pruneRead(new Date(clock.now().getTime() - days * 24 * 60 * 60 * 1000).toISOString()),
  };
}
