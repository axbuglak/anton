import { RepositoryError } from "@anton/domain";
import type { ApprovalActor, ApprovalDecision, ApprovalRepository, Clock } from "@anton/domain";
import { toolCallHashesEqual } from "@anton/policy";
import {
  MAX_APPROVAL_LIST_LIMIT,
  approvalListQuerySchema,
  approvalParamsSchema,
  approveRequestSchema,
  rejectRequestSchema,
} from "@anton/shared";
import type { ApprovalDetail, ApprovalList, DecideApprovalResponse } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import type { ApprovalQueries } from "../approval/approval-queries.js";
import type { ApprovalUseCases } from "../approval/decide-approval.js";
import { actorOf } from "../auth/actor.js";
import { ApprovalRequestError } from "./approval-errors.js";
import { parseBody, parseParams, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const APPROVALS_PATH = "/api/v1/approvals";
const APPROVAL_PATH = `${APPROVALS_PATH}/:id`;
const GET_ONLY = { exposeHeadRoute: false } as const;

export interface ApprovalApiDeps {
  readonly queries: ApprovalQueries;
  readonly useCases: ApprovalUseCases;
  readonly approvals: Pick<ApprovalRepository, "get">;
  readonly clock: Clock;
}

/**
 * Owns GET /api/v1/approvals (status filter, default pending), GET /api/v1/approvals/:id, and
 * POST /api/v1/approvals/:id/approve and /reject (ADR-0040). Decisions go through
 * `decideApproval` (decide, then resume). There is no bulk route and no "remember" route.
 * Error texts are fixed and never echo content. Only the detail of a pending approval carries the
 * exact arguments.
 */
export function registerApprovalRoutes(app: FastifyInstance, deps: ApprovalApiDeps): void {
  app.get(APPROVALS_PATH, GET_ONLY, async (request, reply) => {
    const query = parseQuery(approvalListQuerySchema, request.query);
    const page = deps.queries.list(query.status ?? "pending", MAX_APPROVAL_LIST_LIMIT);
    const body: ApprovalList = { items: [...page.items], hasMore: page.hasMore };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(APPROVAL_PATH, GET_ONLY, async (request, reply) => {
    const { id } = parseParams(approvalParamsSchema, request.params);
    const detail: ApprovalDetail | null = deps.queries.detail(id);
    if (detail === null) throw new RepositoryError("approval_not_found", id);
    return reply.status(HTTP_OK).send(detail);
  });

  function decide(
    id: string,
    decision: ApprovalDecision,
    echoedHash: string | undefined,
    requireReviewable: boolean,
    // The session's actor, set by the auth hook: never taken from the request body (ADR-0042).
    actor: ApprovalActor,
  ): DecideApprovalResponse {
    const approval = deps.approvals.get(id);
    if (approval === null) throw new RepositoryError("approval_not_found", id);
    // A hash the user did not see is refused before anything changes.
    if (echoedHash !== undefined && !toolCallHashesEqual(echoedHash, approval.argumentsHash)) {
      throw new ApprovalRequestError("hash_mismatch");
    }
    // Approving needs the full, verified arguments: swapped, missing or shortened ones are refused.
    if (requireReviewable && approval.status === "pending" && !deps.queries.isReviewable(id)) {
      throw new ApprovalRequestError("not_reviewable");
    }
    const result = deps.useCases.decideApproval(id, decision, actor, "web");
    switch (result.outcome) {
      case "decided":
        return { outcome: "decided", status: result.status, resumed: result.resumed };
      case "not_found":
        throw new RepositoryError("approval_not_found", id);
      case "stale": {
        const overdue = deps.approvals.get(id);
        const expired =
          overdue?.status === "expired" ||
          (overdue?.status === "pending" && overdue.expiresAt <= deps.clock.now().toISOString());
        throw new ApprovalRequestError(expired ? "expired" : "stale");
      }
      case "unreadable":
        throw new RepositoryError("corrupt_row", id);
    }
  }

  app.post(`${APPROVAL_PATH}/approve`, async (request, reply) => {
    const { id } = parseParams(approvalParamsSchema, request.params);
    const body = parseBody(approveRequestSchema, request.body ?? {});
    return reply
      .status(HTTP_OK)
      .send(decide(id, "approve", body.argumentsHash, true, actorOf(request).actor));
  });

  app.post(`${APPROVAL_PATH}/reject`, async (request, reply) => {
    const { id } = parseParams(approvalParamsSchema, request.params);
    parseBody(rejectRequestSchema, request.body ?? {});
    return reply
      .status(HTTP_OK)
      .send(decide(id, "reject", undefined, false, actorOf(request).actor));
  });
}
