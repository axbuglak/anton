import { AuditError, type AuditLog, type AuditQuery } from "@anton/domain";
import { auditQuerySchema } from "@anton/shared";
import type { AuditPageDto } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { RequestValidationError, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const AUDIT_PATH = "/api/v1/audit";
const GET_ONLY = { exposeHeadRoute: false } as const;

export interface AuditApiDeps {
  readonly audit: Pick<AuditLog, "list">;
}

/**
 * Owns GET /api/v1/audit (ADR-0041). Read-only: there is no route that writes, edits, deletes or
 * prunes audit rows. `runId` gives one run's timeline, oldest first. A bad cursor or time range
 * is a validation failure with a fixed text.
 */
export function registerAuditRoutes(app: FastifyInstance, deps: AuditApiDeps): void {
  app.get(AUDIT_PATH, GET_ONLY, async (request, reply) => {
    const query = parseQuery(auditQuerySchema, request.query);
    const asked: AuditQuery = {
      ...(query.runId === undefined ? {} : { runId: query.runId }),
      ...(query.type === undefined ? {} : { type: query.type }),
      ...(query.from === undefined ? {} : { from: query.from }),
      ...(query.to === undefined ? {} : { to: query.to }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.order === undefined ? {} : { order: query.order }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    };
    let page;
    try {
      page = deps.audit.list(asked);
    } catch (error) {
      if (error instanceof AuditError && error.code === "invalid_query") {
        // A bad cursor or time range: the same fixed 400 as any other invalid query.
        throw new RequestValidationError([{ path: "query", code: "invalid_value" }]);
      }
      throw error;
    }
    const body: AuditPageDto = {
      items: page.items.map((event) => ({
        id: event.id,
        occurredAt: event.occurredAt,
        type: event.type,
        actor: event.actor,
        resourceType: event.resourceType,
        resourceId: event.resourceId,
        runId: event.runId,
        metadata: { ...event.metadata },
      })),
      ...(page.unreadable.length === 0 ? {} : { unreadable: [...page.unreadable] }),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
    return reply.status(HTTP_OK).send(body);
  });
}
