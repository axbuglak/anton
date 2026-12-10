import type { Notification } from "@anton/domain";
import type { NotificationChannel } from "../notifications/channel.js";
import type { EnqueueInput } from "../job.js";
import { PUSH_JOB_TYPE } from "./push-payload.js";
import type { PushSubscriptionStore } from "./push-subscription-store.js";

export const PUSH_MAX_ATTEMPTS = 5;

/**
 * Closed shape of a delivery job: ids and the closed kind. The text is rebuilt from the fixed
 * phrases when the job runs, so no notification title or body is ever stored in the queue.
 */
export type PushJobPayload = {
  readonly subscriptionId: string;
  readonly notificationId: string;
  readonly kind: Notification["kind"];
};

export interface PushChannelOptions {
  readonly store: Pick<PushSubscriptionStore, "listActive" | "pruneInactive">;
  /** Late-bound by the composition root: the queue is built after the notification service. */
  readonly enqueue: (input: EnqueueInput) => unknown;
}

/**
 * Web Push as one more channel (Strategy, ADR-0054, ADR-0055). It is interruptive, so the
 * service holds it back during quiet hours and for repeats. It only enqueues: one job per
 * subscription and notification, keyed so a second call cannot make a second job. A failure of one
 * subscription's enqueue does not stop the others.
 */
export function createPushChannel(options: PushChannelOptions): NotificationChannel {
  return {
    id: "web_push",
    interruptive: true,
    deliver(notification) {
      options.store.pruneInactive();
      let failures = 0;
      for (const subscription of options.store.listActive()) {
        const payload: PushJobPayload = {
          subscriptionId: subscription.id,
          notificationId: notification.id,
          kind: notification.kind,
        };
        try {
          options.enqueue({
            type: PUSH_JOB_TYPE,
            payload,
            idempotencyKey: `push:${subscription.id}:${notification.id}`,
            maxAttempts: PUSH_MAX_ATTEMPTS,
            // A repeat can at worst show one notification twice, which the topic and tag collapse.
            replaySafe: true,
          });
        } catch {
          failures += 1;
        }
      }
      // Fixed text: the service reports only the class name.
      if (failures > 0) throw new Error("PushEnqueueFailed");
    },
  };
}
