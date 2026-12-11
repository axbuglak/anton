import {
  integrationParamsSchema,
  integrationPinDecisionRequestSchema,
  integrationPinRevokeRequestSchema,
  integrationToggleRequestSchema,
  integrationToolParamsSchema,
} from "@anton/shared";
import type {
  IntegrationDetail,
  IntegrationList,
  IntegrationPinResponse,
  IntegrationToggleResponse,
  OkResponse,
} from "@anton/shared";
import type { Clock } from "@anton/domain";
import type { FastifyInstance } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import { createWindowLimiter } from "../auth/lockout-limiter.js";
import type { LockoutCheck } from "../auth/lockout-limiter.js";
import { actorOf } from "../auth/actor.js";
import { IntegrationRequestError } from "../integrations/integration-errors.js";
import type { IntegrationRegistry } from "../integrations/integration-registry.js";
import { parseBody, parseParams } from "./validation.js";

const HTTP_OK = 200;
const INTEGRATIONS_PATH = "/api/v1/integrations";
const INTEGRATION_PATH = `${INTEGRATIONS_PATH}/:id`;
const GET_ONLY = { exposeHeadRoute: false } as const;

/** A toggle or a decision is a deliberate click: 30 a minute per session is far above real use. */
export const INTEGRATION_CHANGES_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

export interface IntegrationApiDeps {
  readonly integrations: IntegrationRegistry;
  /** Injectable for tests. */
  readonly clock?: Clock;
}

/**
 * Owns GET /api/v1/integrations (+ /:id) and the POST switches (ADR-0047): integration and tool
 * enable/disable, and the MCP pin decisions bound to the echoed hashes (the semantics of
 * ADR-0040: a stale echo is a 409 and nothing changes). The actor is the session's, never the
 * body's. Error texts are fixed. No route returns a tool description.
 */
export function registerIntegrationRoutes(app: FastifyInstance, deps: IntegrationApiDeps): void {
  const { integrations } = deps;
  const clock = deps.clock ?? { now: () => new Date() };
  const limiters = new Map<string, () => LockoutCheck>();
  const MAX_BUCKETS = 64;

  // Per session (one bucket for localhost-dev). Bounded: past the cap, the oldest bucket goes.
  app.addHook("preHandler", async (request, reply) => {
    if (request.method !== "POST" || !request.url.startsWith(INTEGRATIONS_PATH)) return;
    const key = actorOf(request).sessionId ?? "local";
    let limiter = limiters.get(key);
    if (limiter === undefined) {
      if (limiters.size >= MAX_BUCKETS) {
        const oldest = limiters.keys().next().value;
        if (oldest !== undefined) limiters.delete(oldest);
      }
      limiter = createWindowLimiter({
        clock,
        maxRequests: INTEGRATION_CHANGES_PER_MINUTE,
        windowMs: WINDOW_MS,
      });
      limiters.set(key, limiter);
    }
    const check = limiter();
    if (check.allowed) return;
    void reply.header("retry-after", String(check.retryAfterSeconds));
    return sendErrorResponse(reply, request, 429, "too_many_requests", "Too many requests.");
  });

  app.get(INTEGRATIONS_PATH, GET_ONLY, async (_request, reply) => {
    const body: IntegrationList = { items: [...integrations.list()] };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(INTEGRATION_PATH, GET_ONLY, async (request, reply) => {
    const { id } = parseParams(integrationParamsSchema, request.params);
    const detail: IntegrationDetail | undefined = integrations.detail(id);
    if (detail === undefined) throw new IntegrationRequestError("not_found");
    return reply.status(HTTP_OK).send(detail);
  });

  for (const action of ["enable", "disable"] as const) {
    app.post(`${INTEGRATION_PATH}/${action}`, async (request, reply) => {
      const { id } = parseParams(integrationParamsSchema, request.params);
      parseBody(integrationToggleRequestSchema, request.body ?? {});
      const change = await integrations.setEnabled(id, action === "enable", actorOf(request).actor);
      const body: IntegrationToggleResponse = {
        ok: true,
        ...(change.health === undefined ? {} : { health: change.health }),
      };
      return reply.status(HTTP_OK).send(body);
    });

    app.post(`${INTEGRATION_PATH}/tools/:toolId/${action}`, async (request, reply) => {
      const { id, toolId } = parseParams(integrationToolParamsSchema, request.params);
      parseBody(integrationToggleRequestSchema, request.body ?? {});
      integrations.setToolEnabled(id, toolId, action === "enable", actorOf(request).actor);
      const body: OkResponse = { ok: true };
      return reply.status(HTTP_OK).send(body);
    });
  }

  app.post(`${INTEGRATION_PATH}/pins/approve`, async (request, reply) => {
    const { id } = parseParams(integrationParamsSchema, request.params);
    const body = parseBody(integrationPinDecisionRequestSchema, request.body);
    const result: IntegrationPinResponse = {
      outcome: "decided",
      changed: integrations.approvePins(id, body),
    };
    return reply.status(HTTP_OK).send(result);
  });

  app.post(`${INTEGRATION_PATH}/pins/reject`, async (request, reply) => {
    const { id } = parseParams(integrationParamsSchema, request.params);
    const body = parseBody(integrationPinDecisionRequestSchema, request.body);
    const result: IntegrationPinResponse = {
      outcome: "decided",
      changed: integrations.rejectPins(id, body),
    };
    return reply.status(HTTP_OK).send(result);
  });

  app.post(`${INTEGRATION_PATH}/pins/revoke`, async (request, reply) => {
    const { id } = parseParams(integrationParamsSchema, request.params);
    const body = parseBody(integrationPinRevokeRequestSchema, request.body);
    const result: IntegrationPinResponse = {
      outcome: "decided",
      changed: integrations.revokePin(id, body.toolName),
    };
    return reply.status(HTTP_OK).send(result);
  });
}
