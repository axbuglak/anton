import type {
  ApprovalConsumeOutcome,
  ApprovalGate,
  ApprovalGateCall,
  ApprovalLookup,
  ApprovalStanding,
  PendingApproval,
} from "@anton/agent-runtime";
import { RepositoryError } from "@anton/domain";
import type { Approval, ApprovalRepository, RiskLevel } from "@anton/domain";
import { ApprovalServiceError, hashToolCall } from "@anton/policy";
import type { ApprovalService } from "@anton/policy";
import { effectiveRisk } from "./summaries.js";
import type { ToolCatalog } from "@anton/tool-registry";

export interface ApprovalGateDeps {
  readonly service: ApprovalService;
  readonly approvals: Pick<ApprovalRepository, "listByRun">;
  readonly catalog: Pick<ToolCatalog, "get">;
}

function standingOf(approval: Approval): ApprovalStanding {
  switch (approval.status) {
    case "approved":
      return "approved";
    case "pending":
      return "pending";
    case "rejected":
    case "revoked":
      return "declined";
    case "expired":
      return "expired";
    case "consumed":
      return "invalid";
  }
}

function toPending(approval: Approval, risk: RiskLevel): PendingApproval {
  return {
    approvalId: approval.id,
    toolId: approval.toolId,
    risk: effectiveRisk(risk, approval.summary),
    summary: approval.summary,
    expiresAt: approval.expiresAt,
  };
}

/**
 * Adapts the approval service to the port the pipeline sees (ADR-0039). The only place where the
 * pipeline's calls turn into hashes: always through `hashToolCall`, never `hashArguments`.
 */
export function createApprovalGate(deps: ApprovalGateDeps): ApprovalGate {
  function request(call: ApprovalGateCall) {
    const tool = deps.catalog.get(call.toolId);
    if (tool === undefined) return { kind: "refused" } as const;
    try {
      // A fresh decision is always required: an open `approved` row left over from a resume that
      // failed must never authorize a retried identical call. Only the resume path (`lookup`)
      // may use an approved row (ADR-0039).
      const hash = hashToolCall(call.toolId, call.input);
      for (const row of deps.approvals.listByRun(call.runId)) {
        if (row.status === "approved" && row.toolId === call.toolId && row.argumentsHash === hash) {
          deps.service.revoke(row.id);
        }
      }
      const approval = deps.service.request(call);
      return { kind: "pending", approval: toPending(approval, tool.risk) } as const;
    } catch (error) {
      // Not approvable (unknown tool, arguments that cannot be hashed): fail closed, no detail.
      if (error instanceof ApprovalServiceError) {
        return { kind: "refused" } as const;
      }
      throw error;
    }
  }

  /** The newest approval of the run for exactly this call that has not been consumed. */
  function lookup(call: ApprovalGateCall): ApprovalLookup | undefined {
    const tool = deps.catalog.get(call.toolId);
    if (tool === undefined) return undefined;
    let hash: string;
    try {
      hash = hashToolCall(call.toolId, call.input);
    } catch {
      return undefined;
    }
    const matching = deps.approvals
      .listByRun(call.runId)
      .filter((approval) => approval.toolId === call.toolId && approval.argumentsHash === hash)
      .filter((approval) => approval.status !== "consumed");
    const latest = matching.at(-1);
    if (latest === undefined) return undefined;
    if (latest.status === "approved") {
      // Verification marks an overdue approval expired and checks tool and permissions.
      const verified = deps.service.verifyForExecution(latest.id, call.toolId, call.input);
      if (!verified.ok) {
        return {
          approval: toPending(latest, tool.risk),
          standing: verified.reason === "expired" ? "expired" : "invalid",
        };
      }
    }
    const fresh =
      deps.approvals.listByRun(call.runId).find((row) => row.id === latest.id) ?? latest;
    return { approval: toPending(fresh, tool.risk), standing: standingOf(fresh) };
  }

  function consume(
    approvalId: string,
    call: ApprovalGateCall,
    execution: { readonly id: string; readonly idempotencyKey: string },
  ): ApprovalConsumeOutcome {
    try {
      const result = deps.service.consumeForExecution(approvalId, call, execution);
      if (result.outcome === "consumed") return { kind: "consumed", executionId: execution.id };
      return { kind: "refused", standing: result.reason === "expired" ? "expired" : "invalid" };
    } catch (error) {
      // Never retried with the same key (ADR-0038): a duplicate means the call was handled.
      if (error instanceof RepositoryError && error.code === "duplicate_tool_execution") {
        return { kind: "duplicate" };
      }
      throw error;
    }
  }

  return { request, lookup, consume };
}
