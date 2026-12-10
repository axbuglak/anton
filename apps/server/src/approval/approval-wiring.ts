import { createApprovalService } from "@anton/policy";
import type { ApprovalService } from "@anton/policy";
import type { ApprovalRepository, Clock, IdGenerator } from "@anton/domain";
import type { ToolRegistry } from "@anton/tool-registry";
import type { ApprovalWiring } from "../application/create-chat-services.js";
import { createApprovalGate } from "./approval-gate.js";
import { APPROVAL_SUMMARIES, PER_CALL_GRANTABLE_PERMISSIONS } from "./summaries.js";

export interface ApprovalStack {
  readonly service: ApprovalService;
  readonly wiring: ApprovalWiring;
}

/**
 * The one place the approval service, the gate and the chat wiring are put together. The caller
 * passes the SAME clock and ids the repositories were built with (ADR-0038).
 */
export function createApprovalStack(parts: {
  readonly approvals: ApprovalRepository;
  readonly registry: ToolRegistry;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly redact: (text: string) => string;
  readonly ttlMs?: number;
}): ApprovalStack {
  const { approvals, registry } = parts;
  const service = createApprovalService({
    approvals,
    tools: { get: (id) => registry.get(id) },
    ids: parts.ids,
    clock: parts.clock,
    redact: parts.redact,
    summaries: APPROVAL_SUMMARIES,
    ...(parts.ttlMs === undefined ? {} : { ttlMs: parts.ttlMs }),
  });
  const wiring: ApprovalWiring = {
    createGate: ({ approvals: repository, catalog }) =>
      createApprovalGate({ service, approvals: repository, catalog }),
    control: {
      revokeOpen: (runId) =>
        approvals
          .listByRun(runId)
          .filter((row) => row.status === "pending" || row.status === "approved")
          .filter((row) => service.revoke(row.id).outcome === "decided")
          .map((row) => row.id),
      expireDue: () => service.expireDue(),
    },
    perCallGrantable: PER_CALL_GRANTABLE_PERMISSIONS,
  };
  return { service, wiring };
}
