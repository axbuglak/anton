import { z } from "zod";
import { NOTIFICATION_KINDS } from "@anton/domain";
import type { JobHandler } from "../handler-registry.js";
import type { EffectGuard } from "../idempotency.js";
import { effectKey } from "../idempotency.js";
import { PermanentError, TransientError } from "../retry-policy.js";
import { PUSH_JOB_TYPE, buildPushPayload, serializePushPayload } from "./push-payload.js";
import type { PushJobPayload } from "./push-channel.js";
import type { PushSendResult, PushSender } from "./push-sender.js";
import { topicFor } from "./push-sender.js";
import type { PushSubscriptionStore } from "./push-subscription-store.js";

export const PUSH_TTL_SECONDS = 60 * 60;

export const pushJobPayloadSchema = z.strictObject({
  subscriptionId: z.string().regex(/^psb_[A-Za-z0-9]{1,64}$/),
  notificationId: z.string().regex(/^ntf_[A-Za-z0-9]{1,64}$/),
  kind: z.enum(NOTIFICATION_KINDS),
});

class NotSent extends Error {
  constructor(readonly result: Exclude<PushSendResult, { status: "sent" }>) {
    super("Push was not sent");
    this.name = "NotSent";
  }
}

/**
 * Delivers one push (ADR-0055). `replaySafe` is true because a duplicate push is acceptable: the
 * effect guard (`runChecked`) is at least once (a crash between the POST and the marker repeats
 * it), and the topic and the notification tag make the device collapse the copy.
 *
 * Failures: 404 and 410 remove the subscription, then fail permanently (nothing to retry); 429,
 * 5xx and network errors are `TransientError`, so the queue retries with backoff; anything else
 * is permanent. A subscription that vanished or whose session ended is a quiet success.
 */
export function createPushHandler(deps: {
  readonly store: Pick<
    PushSubscriptionStore,
    "get" | "remove" | "markSuccess" | "pruneInactive" | "listActive"
  >;
  readonly sender: PushSender;
  readonly guard: EffectGuard;
}): JobHandler<PushJobPayload> {
  return {
    type: PUSH_JOB_TYPE,
    payloadSchema: pushJobPayloadSchema,
    async run(payload, context) {
      deps.store.pruneInactive();
      const subscription = deps.store.get(payload.subscriptionId);
      if (subscription === null) return undefined;
      // The device may have signed out or expired since the job was queued.
      if (!deps.store.listActive().some((active) => active.id === subscription.id)) {
        return undefined;
      }
      const text = serializePushPayload(buildPushPayload(payload.kind, payload.notificationId));
      try {
        await deps.guard.runChecked(PUSH_JOB_TYPE, effectKey(context.job), async () => {
          const result = await deps.sender.send(subscription, text, {
            ttlSeconds: PUSH_TTL_SECONDS,
            topic: topicFor(payload.kind, payload.notificationId),
          });
          if (result.status !== "sent") throw new NotSent(result);
        });
      } catch (error) {
        if (!(error instanceof NotSent)) throw error;
        const result = error.result;
        if (result.status === "gone") {
          deps.store.remove(subscription.id);
          throw new PermanentError("push_subscription_gone");
        }
        if (result.status === "transient") throw new TransientError(result.code);
        throw new PermanentError(result.code);
      }
      deps.store.markSuccess(subscription.id);
      return undefined;
    },
  };
}
