import type { SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator } from "@anton/domain";
import {
  createInAppChannel,
  createNotificationService,
  createSqliteNotificationStore,
  parseQuietHours,
  type InAppChannel,
  type NotificationChannel,
  type NotificationService,
} from "@anton/jobs";
import type { NotificationsConfig } from "./config/app-config.js";
import type { Logger } from "./logging/logger.js";

const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface NotificationsStack {
  readonly service: NotificationService;
  readonly inApp: InAppChannel;
  stop(): void;
}

/**
 * Builds the notification service with the in-app channel (ADR-0054). Reports go to the log as
 * kinds, channel ids and class names only. Nothing here throws into a caller: the service
 * returns an outcome, and a failed delivery never loses the stored record. Read notifications
 * older than the retention are pruned at start and daily; unread ones are never pruned.
 */
export function wireNotifications(parts: {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly config: NotificationsConfig;
  /** Further channels, such as Web Push (P9-03). The in-app channel is always first. */
  readonly extraChannels?: readonly NotificationChannel[];
}): NotificationsStack {
  const { logger, config } = parts;
  const inApp = createInAppChannel();
  const service = createNotificationService({
    store: createSqliteNotificationStore(parts.database),
    clock: parts.clock,
    ids: parts.ids,
    channels: [inApp.channel, ...(parts.extraChannels ?? [])],
    rateLimitMax: config.rateLimitMax,
    ...(config.quietHours === undefined
      ? {}
      : { quietHours: parseQuietHours(config.quietHours, config.timeZone) }),
    onRateLimited: (kind) => {
      logger.warn({ kind }, "notification rate limited");
    },
    onChannelFailure: (failure) => {
      logger.warn({ ...failure }, "notification channel failed");
    },
    onStoreFailure: () => {
      logger.error({}, "notification could not be stored");
    },
  });

  const prune = (): void => {
    if (config.retentionDays === 0) return;
    try {
      service.pruneRead(config.retentionDays);
    } catch {
      logger.warn({}, "notification pruning failed");
    }
  };
  prune();
  const timer = setInterval(prune, PRUNE_INTERVAL_MS);
  timer.unref();
  return {
    service,
    inApp,
    stop: () => {
      clearInterval(timer);
    },
  };
}
