import { checkPushEndpoint, type PushSubscriptionStore } from "@anton/jobs";
import type { Clock } from "@anton/domain";
import { pushSubscriptionParamsSchema, pushSubscriptionRequestSchema } from "@anton/shared";
import type { OkResponse, PushConfig, PushSubscriptionResponse } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import { createWindowLimiter } from "../auth/lockout-limiter.js";
import { actorOf } from "../auth/actor.js";
import { parseBody, parseParams } from "./validation.js";

const PUSH_PATH = "/api/v1/push";
const REGISTRATIONS_PER_MINUTE = 10;
const MS_PER_MINUTE = 60_000;
const GET_ONLY = { exposeHeadRoute: false } as const;

export interface PushApiDeps {
  /** Undefined: push is off (no VAPID keys). The routes then answer `push_disabled`. */
  readonly vapidPublicKey: string | undefined;
  readonly store: Pick<PushSubscriptionStore, "add" | "get" | "remove">;
  readonly allowlist: readonly string[];
  readonly clock: Clock;
}

/**
 * Device registration for Web Push (ADR-0055). Behind the default-deny auth hook; CSRF applies to
 * POST and DELETE. A subscription belongs to the session that made it, so only that session may
 * remove it, and ending the session removes it (a trigger in migration 0017). The endpoint is a URL
 * the server will POST to, so it is validated here and again at send time.
 */
export function registerPushRoutes(app: FastifyInstance, deps: PushApiDeps): void {
  // One window per session, so one noisy client cannot use up another's registrations.
  const limiters = new Map<string, ReturnType<typeof createWindowLimiter>>();
  const registrationsFor = (sessionId: string | null): ReturnType<typeof createWindowLimiter> => {
    const key = sessionId ?? "";
    let limiter = limiters.get(key);
    if (limiter === undefined) {
      limiter = createWindowLimiter({
        clock: deps.clock,
        maxRequests: REGISTRATIONS_PER_MINUTE,
        windowMs: MS_PER_MINUTE,
      });
      limiters.set(key, limiter);
    }
    return limiter;
  };

  app.get(`${PUSH_PATH}/config`, GET_ONLY, async (_request, reply) => {
    const body: PushConfig =
      deps.vapidPublicKey === undefined
        ? { enabled: false }
        : { enabled: true, publicKey: deps.vapidPublicKey };
    return reply.send(body);
  });

  app.post(`${PUSH_PATH}/subscriptions`, async (request, reply) => {
    if (deps.vapidPublicKey === undefined) {
      return sendErrorResponse(reply, request, 404, "push_disabled", "Push notifications are off.");
    }
    const window = registrationsFor(actorOf(request).sessionId)();
    if (!window.allowed) {
      void reply.header("retry-after", String(window.retryAfterSeconds));
      return sendErrorResponse(reply, request, 429, "too_many_requests", "Too many requests.");
    }
    const body = parseBody(pushSubscriptionRequestSchema, request.body);
    const checked = checkPushEndpoint(body.endpoint, deps.allowlist);
    // Only the canonical form is stored: a spelling that normalizes differently (a default port,
    // an upper-case scheme, a tab) would otherwise make a second row for one device.
    if (!checked.ok || checked.url.href !== body.endpoint) {
      // Fixed text: the reason and the URL are never echoed.
      return sendErrorResponse(
        reply,
        request,
        400,
        "push_endpoint_refused",
        "This push service address is not accepted.",
      );
    }
    let outcome: ReturnType<typeof deps.store.add>;
    try {
      outcome = deps.store.add({
        sessionId: actorOf(request).sessionId,
        endpoint: body.endpoint,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
      });
    } catch {
      // A CHECK in the table that validation missed must not become a 500.
      return sendErrorResponse(
        reply,
        request,
        400,
        "push_endpoint_refused",
        "This push service address is not accepted.",
      );
    }
    if (outcome.status === "in_use") {
      return sendErrorResponse(
        reply,
        request,
        409,
        "push_endpoint_in_use",
        "This device is already registered by another session.",
      );
    }
    if (outcome.status === "limit_reached") {
      return sendErrorResponse(
        reply,
        request,
        429,
        "push_limit_reached",
        "Too many devices are registered. Remove one first.",
      );
    }
    const response: PushSubscriptionResponse = { id: outcome.record.id };
    return reply.status(outcome.status === "created" ? 201 : 200).send(response);
  });

  app.delete(`${PUSH_PATH}/subscriptions/:id`, async (request, reply) => {
    const { id } = parseParams(pushSubscriptionParamsSchema, request.params);
    const existing = deps.store.get(id);
    // Another session's device looks like a missing one: no oracle for ids.
    if (existing === null || existing.sessionId !== actorOf(request).sessionId) {
      return sendErrorResponse(reply, request, 404, "not_found", "Route not found");
    }
    deps.store.remove(id);
    const response: OkResponse = { ok: true };
    return reply.send(response);
  });
}
