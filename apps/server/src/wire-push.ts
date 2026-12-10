import type { SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator } from "@anton/domain";
import {
  createEffectGuard,
  createPushChannel,
  createPushHandler,
  createSqlitePushSubscriptionStore,
  createWebPushSender,
  type EnqueueInput,
  type JobHandlerRegistry,
  type NotificationChannel,
  type PushSender,
  type PushSubscriptionStore,
} from "@anton/jobs";
import type { PushApiDeps } from "./api/push-routes.js";
import type { PushConfig } from "./config/app-config.js";
import type { Logger } from "./logging/logger.js";

export interface PushStack {
  readonly store: PushSubscriptionStore;
  /** Absent when push is off: no channel is added and no job type is registered. */
  readonly channel: NotificationChannel | undefined;
  /** Routes deps. The routes exist either way, so the web UI can learn that push is off. */
  readonly api: PushApiDeps;
  /** Called once the queue exists: connects the channel and registers `push.deliver`. */
  attach(jobs: {
    readonly queue: { enqueue(input: EnqueueInput): unknown };
    readonly handlers: JobHandlerRegistry;
  }): void;
}

/**
 * Web Push wiring (ADR-0055). Push is on only when all three VAPID values are configured
 * (config validation already insists on all or none). The notification service is built before
 * the queue, so the channel enqueues through a binding that `attach` fills in later. `sender` is
 * injectable: tests pass a fake, and the real push services are never contacted from a test.
 */
export function wirePush(parts: {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly config: PushConfig;
  readonly sender?: PushSender;
}): PushStack {
  const { config, logger } = parts;
  const store = createSqlitePushSubscriptionStore(parts.database, {
    clock: parts.clock,
    ids: parts.ids,
  });
  const vapid = config.vapid;
  const api: PushApiDeps = {
    vapidPublicKey: vapid?.publicKey,
    store,
    allowlist: config.endpointAllowlist,
    clock: parts.clock,
  };
  if (vapid === undefined) {
    return { store, channel: undefined, api, attach: () => undefined };
  }
  let enqueue: ((input: EnqueueInput) => unknown) | undefined;
  const channel = createPushChannel({
    store,
    enqueue: (input) => {
      if (enqueue === undefined) throw new Error("PushQueueNotReady");
      return enqueue(input);
    },
  });
  const sender =
    parts.sender ??
    createWebPushSender({
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      vapidSubject: vapid.subject,
      clock: parts.clock,
      allowlist: config.endpointAllowlist,
    });
  return {
    store,
    channel,
    api,
    attach: (jobs) => {
      enqueue = (input) => jobs.queue.enqueue(input);
      jobs.handlers.register(
        createPushHandler({
          store,
          sender,
          guard: createEffectGuard(parts.database, { clock: parts.clock }),
        }),
      );
      logger.info({ endpointHosts: config.endpointAllowlist.length }, "web push enabled");
    },
  };
}
