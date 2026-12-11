import { isTerminalRunStatus } from "@anton/domain";
import type {
  ApprovalActor,
  ApprovalChannel,
  ApprovalDecision,
  ApprovalRepository,
  EventBus,
  RunRepository,
} from "@anton/domain";
import type { ApprovalService } from "@anton/policy";
import type { ChatService } from "../application/chat-service.js";
import { describeError } from "../application/log-fields.js";
import { createRunPublisher } from "../application/run-event-publisher.js";
import type { Logger } from "../logging/logger.js";

/**
 * How a decision came out, in values a caller maps to a user-facing message. `stale` means
 * nothing changed and the approval is NOT decidable (expired, already decided, or the run is not
 * paused for it). `not_found` and `unreadable` are failures, never success (ADR-0038).
 */
export type DecideApprovalResult =
  | {
      readonly outcome: "decided";
      readonly status: "approved" | "rejected";
      readonly resumed: boolean;
    }
  | { readonly outcome: "stale" }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "unreadable" };

export interface ApprovalUseCaseDeps {
  readonly service: ApprovalService;
  readonly approvals: Pick<ApprovalRepository, "get" | "listByRun">;
  readonly runs: Pick<RunRepository, "get" | "listAwaitingApproval">;
  readonly bus: EventBus;
  readonly chat: Pick<ChatService, "resumeRun">;
  readonly logger: Logger;
}

export interface ApprovalUseCases {
  /**
   * The application-level decision (P5-04 puts HTTP in front of it). `actor` comes from the
   * session, never from the model: no tool reaches this function.
   */
  decideApproval(
    approvalId: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    /** Where the user decided: audited, never used for any permission decision. */
    channel?: ApprovalChannel,
  ): DecideApprovalResult;
  /** Expires overdue approvals and resumes the runs that were waiting on them ("expired"). */
  sweepExpiredApprovals(): number;
}

export function createApprovalUseCases(deps: ApprovalUseCaseDeps): ApprovalUseCases {
  function publishDecided(approvalId: string, status: "approved" | "rejected" | "expired"): void {
    const approval = deps.approvals.get(approvalId);
    if (approval === null) return;
    const run = deps.runs.get(approval.runId);
    // Only a run that is still alive: an event for a finished or unknown run would open a bus run
    // that never gets a terminal event and would sit in the bus until evicted.
    if (run === null || isTerminalRunStatus(run.status)) return;
    try {
      // The bus insists a run starts with `run.started`: a run that outlived a restart has no buffer.
      const publisher = createRunPublisher(deps.bus, {
        runId: run.id,
        conversationId: run.conversationId,
      });
      const probe = deps.bus.subscribe(run.id, {
        onEvent: () => undefined,
        onClose: () => undefined,
      });
      if (probe.status === "unknown-run" && run.userMessageId !== null) {
        publisher.started(run.userMessageId);
      } else if (probe.status === "subscribed") {
        probe.subscription.unsubscribe();
      }
      publisher.approvalDecided({ approvalId, status });
    } catch (error) {
      deps.logger.warn({ approvalId, ...describeError(error) }, "approval event publish failed");
    }
  }

  /** Logs the error code and the run id only, and reports whether the run was resumed. */
  function tryResume(runId: string): boolean {
    try {
      return deps.chat.resumeRun(runId).outcome === "resumed";
    } catch (error) {
      deps.logger.error({ runId, ...describeError(error) }, "resuming a paused run failed");
      return false;
    }
  }

  function decideApproval(
    approvalId: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    channel?: ApprovalChannel,
  ): DecideApprovalResult {
    let result: ReturnType<ApprovalService["decide"]>;
    try {
      result = deps.service.decide(approvalId, decision, actor, channel);
    } catch (error) {
      deps.logger.error({ approvalId, ...describeError(error) }, "approval decision failed");
      return { outcome: "unreadable" };
    }
    if (result.outcome === "not_found") return { outcome: "not_found" };
    // `stale`: nothing changed. Never read it as "still decidable".
    if (result.outcome === "stale") return { outcome: "stale" };
    const status = result.approval.status === "approved" ? "approved" : "rejected";
    publishDecided(approvalId, status);
    // The decision is committed: a resume that throws must not turn it into a failure.
    return { outcome: "decided", status, resumed: tryResume(result.approval.runId) };
  }

  function sweepExpiredApprovals(): number {
    let expired: readonly string[];
    try {
      expired = deps.service.expireDue();
    } catch (error) {
      deps.logger.error({ ...describeError(error) }, "approval expiry sweep failed");
      return 0;
    }
    for (const id of expired) publishDecided(id, "expired");
    // A paused run whose approval ended without a decision continues with "expired".
    // One unreadable run must not stop the others, and nothing may escape a timer callback.
    try {
      for (const run of deps.runs.listAwaitingApproval()) tryResume(run.id);
    } catch (error) {
      deps.logger.error({ ...describeError(error) }, "listing paused runs failed");
    }
    return expired.length;
  }

  return { decideApproval, sweepExpiredApprovals };
}
