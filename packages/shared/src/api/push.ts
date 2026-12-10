import { z } from "zod";

// Web Push device registration (P9-03, ADR-0055). The request is the browser's own
// `PushSubscription.toJSON()` shape. The endpoint is a URL the server will POST to, so the server
// validates it beyond this schema (https, allowlisted host, no private address).

export const MAX_PUSH_ENDPOINT_LENGTH = 1024;

const BASE64URL_P256DH = /^[A-Za-z0-9_-]{87}$/;
const BASE64URL_AUTH = /^[A-Za-z0-9_-]{22}$/;

export const pushSubscriptionIdSchema = z.string().regex(/^psb_[A-Za-z0-9]{1,64}$/);

export const pushSubscriptionRequestSchema = z.strictObject({
  endpoint: z.string().min(12).max(MAX_PUSH_ENDPOINT_LENGTH),
  keys: z.strictObject({
    p256dh: z.string().regex(BASE64URL_P256DH),
    auth: z.string().regex(BASE64URL_AUTH),
  }),
});
export type PushSubscriptionRequest = z.infer<typeof pushSubscriptionRequestSchema>;

export const pushSubscriptionResponseSchema = z.strictObject({ id: pushSubscriptionIdSchema });
export type PushSubscriptionResponse = z.infer<typeof pushSubscriptionResponseSchema>;

export const pushSubscriptionParamsSchema = z.strictObject({ id: pushSubscriptionIdSchema });

/** The public VAPID key is public by design. The private key never leaves the server. */
export const pushConfigSchema = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({ enabled: z.literal(true), publicKey: z.string().regex(BASE64URL_P256DH) }),
]);
export type PushConfig = z.infer<typeof pushConfigSchema>;
