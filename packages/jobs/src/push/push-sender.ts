import { createHash } from "node:crypto";
import type { Clock } from "@anton/domain";
import { checkPushEndpoint, DEFAULT_PUSH_ENDPOINT_ALLOWLIST } from "./endpoint-policy.js";
import {
  PushCryptoError,
  createVapidAuthorization,
  encryptWebPushPayload,
} from "./web-push-crypto.js";

/** What the sender needs of a stored subscription. */
export interface PushTarget {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/**
 * `gone`: the push service says this subscription no longer exists (404, 410): remove it.
 * `transient`: worth another try (429, 5xx, a network failure, a timeout).
 * `rejected`: retrying cannot help (a bad request, VAPID refused, a refused endpoint).
 * Codes are closed strings, never a response body.
 */
export type PushSendResult =
  | { readonly status: "sent" }
  | { readonly status: "gone" }
  | { readonly status: "transient"; readonly code: string }
  | { readonly status: "rejected"; readonly code: string };

export interface PushSendOptions {
  /** Seconds the push service may hold the message while the device is offline. */
  readonly ttlSeconds: number;
  /** Replaces an earlier undelivered message with the same topic (collapse). */
  readonly topic: string;
}

/** The port the delivery job calls. Tests use a fake: the real push services are never called. */
export interface PushSender {
  send(target: PushTarget, payload: string, options: PushSendOptions): Promise<PushSendResult>;
}

export interface WebPushSenderOptions {
  readonly vapidPublicKey: string;
  readonly vapidPrivateKey: string;
  readonly vapidSubject: string;
  readonly clock: Clock;
  readonly allowlist?: readonly string[];
  readonly timeoutMs?: number;
  /** Injected for tests. */
  readonly fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MS_PER_SECOND = 1000;
const TOPIC_CHARS = 32;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;
const HTTP_TOO_MANY = 429;
const HTTP_SERVER_ERROR = 500;

/** RFC 8030 topics are at most 32 URL-safe characters: a hash of the opaque id fits. */
export function topicFor(kind: string, id: string): string {
  return createHash("sha256").update(`${kind}:${id}`).digest("base64url").slice(0, TOPIC_CHARS);
}

function classify(status: number): PushSendResult {
  if (status >= HTTP_OK_MIN && status < HTTP_OK_MAX) return { status: "sent" };
  if (status === 404 || status === 410) return { status: "gone" };
  if (status === HTTP_TOO_MANY || status >= HTTP_SERVER_ERROR) {
    return { status: "transient", code: `push_http_${String(status)}` };
  }
  return { status: "rejected", code: `push_http_${String(status)}` };
}

/**
 * The real sender: RFC 8291 encryption, a VAPID header, one POST with a timeout and no redirect
 * following. The endpoint is checked again here, so a row that predates a stricter allowlist (or a
 * tampered database) is never fetched. Nothing about the response body is read or kept.
 */
export function createWebPushSender(options: WebPushSenderOptions): PushSender {
  const doFetch = options.fetch ?? fetch;
  const allowlist = options.allowlist ?? DEFAULT_PUSH_ENDPOINT_ALLOWLIST;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    async send(target, payload, sendOptions) {
      const checked = checkPushEndpoint(target.endpoint, allowlist);
      if (!checked.ok) return { status: "rejected", code: "push_endpoint_refused" };
      let body: Buffer;
      let authorization: string;
      try {
        body = encryptWebPushPayload({
          plaintext: Buffer.from(payload, "utf8"),
          userAgentPublicKey: target.p256dh,
          authSecret: target.auth,
        });
        authorization = createVapidAuthorization({
          publicKey: options.vapidPublicKey,
          privateKey: options.vapidPrivateKey,
          subject: options.vapidSubject,
          audience: checked.url.origin,
          nowSeconds: Math.floor(options.clock.now().getTime() / MS_PER_SECOND),
        });
      } catch (error) {
        if (error instanceof PushCryptoError) return { status: "rejected", code: "push_bad_keys" };
        throw error;
      }
      let response: Response;
      try {
        response = await doFetch(checked.url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization,
            "content-encoding": "aes128gcm",
            "content-type": "application/octet-stream",
            ttl: String(sendOptions.ttlSeconds),
            urgency: "normal",
            topic: sendOptions.topic,
          },
          body: new Uint8Array(body),
        });
      } catch {
        return { status: "transient", code: "push_network" };
      }
      // Not read: the answer body is not needed and never logged. A failure to close it must not
      // turn a delivered message into a retry (a duplicate push).
      try {
        await response.body?.cancel();
      } catch {
        // Ignored on purpose.
      }
      return classify(response.status);
    },
  };
}
