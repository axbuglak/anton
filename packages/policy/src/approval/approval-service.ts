import {
  CanonicalJsonError,
  CorruptRowError,
  DEFAULT_APPROVAL_TTL_MS,
  MAX_APPROVAL_TTL_MS,
  RepositoryError,
  type Approval,
  type ApprovalActor,
  type ApprovalChannel,
  type ApprovalChangeResult,
  type ApprovalConsumeRefusal,
  type ApprovalDecision,
  type ApprovalRepository,
  type ApprovalStatus,
  type Clock,
  type IdGenerator,
  type JsonValue,
  type NewToolExecution,
  type Permission,
  type RiskLevel,
  type ToolExecution,
} from "@anton/domain";
import { ToolCallHashError } from "./tool-call-hash.js";
import {
  assertValidSummaryDeclaration,
  buildApprovalSummary,
  type SummaryDeclaration,
} from "./approval-summary.js";
import { hashToolCall, toolCallHashesEqual } from "./tool-call-hash.js";

const MIN_APPROVAL_TTL_MS = 1_000;

/** Facts about a tool, read live at each call so a disabled tool or a changed grant is seen. */
export interface ApprovalToolFacts {
  readonly id: string;
  /** Display label from tool metadata. */
  readonly name: string;
  readonly risk: RiskLevel;
  readonly enabled: boolean;
  /** Sorted and unique, as the registry keeps them. */
  readonly permissions: readonly Permission[];
}

export interface ApprovalToolLookup {
  get(toolId: string): ApprovalToolFacts | undefined;
}

export interface ApprovalServiceDeps {
  readonly approvals: ApprovalRepository;
  readonly tools: ApprovalToolLookup;
  readonly ids: IdGenerator;
  /** Must be the clock the repository was built with. */
  readonly clock: Clock;
  /** Masks secrets in the few argument fragments a summary may show. */
  readonly redact: (text: string) => string;
  /** Per tool: the arguments the summary may show. A tool without one gets the fixed head only. */
  readonly summaries?: readonly SummaryDeclaration[];
  /** Lifetime of a new approval. Default 10 minutes, hard maximum 1 hour. */
  readonly ttlMs?: number;
}

export type ApprovalServiceErrorCode = "unknown_tool" | "invalid_input" | "invalid_ttl";

const SERVICE_ERROR_MESSAGES: Record<ApprovalServiceErrorCode, string> = {
  unknown_tool: "The tool is not known.",
  invalid_input: "The tool arguments cannot be approved.",
  invalid_ttl: "The approval lifetime is not valid.",
};

/** Fixed text, never the arguments or the tool name. */
export class ApprovalServiceError extends Error {
  readonly code: ApprovalServiceErrorCode;

  constructor(code: ApprovalServiceErrorCode) {
    super(SERVICE_ERROR_MESSAGES[code]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

/** Why an approval cannot authorize a call. The model is never told which. */
export type ApprovalVerificationFailure =
  | "not_found"
  | "pending"
  | "rejected"
  | "revoked"
  | "expired"
  | "consumed"
  | "tool_mismatch"
  | "arguments_mismatch"
  | "run_mismatch"
  | "tool_unknown"
  | "tool_disabled"
  | "permissions_changed"
  | "run_not_active"
  | "record_unreadable"
  | "invalid_input";

export type ApprovalVerification =
  | { readonly ok: true; readonly approval: Approval; readonly argumentsHash: string }
  | { readonly ok: false; readonly reason: ApprovalVerificationFailure };

export interface ApprovalCall {
  readonly runId: string;
  readonly toolId: string;
  /** The PARSED arguments, the value the tool would run on. */
  readonly input: JsonValue;
}

export type ApprovalDecisionResult =
  | { readonly outcome: "decided"; readonly approval: Approval }
  /**
   * Nothing changed. `actualStatus` is the stored status, which for an overdue pending approval
   * (or one whose run ended) is still `pending`: do NOT read `stale` as "still decidable".
   */
  | { readonly outcome: "stale"; readonly actualStatus: ApprovalStatus }
  /** No approval has this id. A value, not a throw, so a caller maps it to 404 in one place. */
  | { readonly outcome: "not_found" };

export type ApprovalConsumption =
  | { readonly outcome: "consumed"; readonly approval: Approval; readonly execution: ToolExecution }
  | { readonly outcome: "refused"; readonly reason: ApprovalVerificationFailure };

export interface ApprovalService {
  /**
   * Creates a pending approval for exactly this call, or returns the open one that already
   * covers it (so a retry does not pile up records). Throws `ApprovalServiceError`.
   */
  request(call: ApprovalCall): Approval;
  /**
   * `actor` is supplied by the server from the session. The model-facing path has no way to
   * reach this method. A decision on an approval that is not pending, or has expired, is `stale`.
   */
  decide(
    id: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    channel?: ApprovalChannel,
  ): ApprovalDecisionResult;
  /**
   * Read-only check, except that an overdue approval is marked `expired`. A refusal is a value.
   * It throws only for a fault that is not a data problem (for example a closed database): an
   * unreadable (corrupt) stored row is the value `record_unreadable`, never "verified".
   */
  verifyForExecution(id: string, toolId: string, input: JsonValue): ApprovalVerification;
  /**
   * Verifies, then consumes the approval and starts the execution in one transaction. The
   * execution's tool and hash are computed here from `toolId` and `input`: a caller cannot pass a
   * different hash. Never throws for a refusal. Errors from the repository propagate.
   */
  consumeForExecution(
    id: string,
    call: ApprovalCall,
    execution: Pick<NewToolExecution, "id" | "idempotencyKey" | "policy">,
  ): ApprovalConsumption;
  revoke(id: string): ApprovalDecisionResult;
  /** Moves every overdue open approval to `expired`. Returns their ids, sorted. */
  expireDue(): readonly string[];
}

function notFoundAsValue(action: () => ApprovalChangeResult): ApprovalDecisionResult {
  try {
    return toDecisionResult(action());
  } catch (error) {
    if (error instanceof RepositoryError && error.code === "approval_not_found") {
      return { outcome: "not_found" };
    }
    throw error;
  }
}

function toDecisionResult(result: ApprovalChangeResult): ApprovalDecisionResult {
  return result.outcome === "updated"
    ? { outcome: "decided", approval: result.approval }
    : { outcome: "stale", actualStatus: result.actualStatus };
}

const STATUS_FAILURE: Partial<Record<ApprovalStatus, ApprovalVerificationFailure>> = {
  pending: "pending",
  rejected: "rejected",
  revoked: "revoked",
  expired: "expired",
  consumed: "consumed",
};

const CONSUME_REFUSAL_FAILURE: Record<
  Exclude<ApprovalConsumeRefusal, "not_approved">,
  ApprovalVerificationFailure
> = {
  not_found: "not_found",
  expired: "expired",
  run_not_active: "run_not_active",
  tool_mismatch: "tool_mismatch",
  arguments_mismatch: "arguments_mismatch",
  run_mismatch: "run_mismatch",
};

function samePermissions(first: readonly Permission[], second: readonly Permission[]): boolean {
  return first.length === second.length && first.every((name, index) => name === second[index]);
}

export function createApprovalService(deps: ApprovalServiceDeps): ApprovalService {
  const ttlMs = deps.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs < MIN_APPROVAL_TTL_MS || ttlMs > MAX_APPROVAL_TTL_MS) {
    throw new ApprovalServiceError("invalid_ttl");
  }
  const declarations = new Map<string, SummaryDeclaration>();
  for (const declaration of deps.summaries ?? []) {
    assertValidSummaryDeclaration(declaration);
    declarations.set(declaration.toolId, declaration);
  }
  const nowMs = (): number => deps.clock.now().getTime();

  function hashOf(toolId: string, input: JsonValue): string | undefined {
    try {
      return hashToolCall(toolId, input);
    } catch (error) {
      // Not plain JSON, too deep or too large, or a bad tool ID: nothing can be approved.
      // Anything else is a bug and must surface, not read as "invalid input".
      if (error instanceof CanonicalJsonError || error instanceof ToolCallHashError) {
        return undefined;
      }
      throw error;
    }
  }

  function request(call: ApprovalCall): Approval {
    const tool = deps.tools.get(call.toolId);
    if (tool === undefined) throw new ApprovalServiceError("unknown_tool");
    const argumentsHash = hashOf(call.toolId, call.input);
    if (argumentsHash === undefined) throw new ApprovalServiceError("invalid_input");
    const open = deps.approvals.findOpen(call.runId, call.toolId, argumentsHash);
    if (open !== null && Date.parse(open.expiresAt) > nowMs()) return open;
    const summary = buildApprovalSummary(tool, declarations.get(tool.id), call.input, deps.redact);
    try {
      return deps.approvals.create({
        id: deps.ids.next("apr"),
        runId: call.runId,
        toolId: tool.id,
        toolPermissions: [...tool.permissions],
        argumentsHash,
        summary,
        expiresAt: new Date(nowMs() + ttlMs).toISOString(),
      });
    } catch (error) {
      // An overdue open approval blocks a new one until it is marked expired.
      if (error instanceof RepositoryError && error.code === "duplicate_approval") {
        deps.approvals.expireDue();
        return deps.approvals.create({
          id: deps.ids.next("apr"),
          runId: call.runId,
          toolId: tool.id,
          toolPermissions: [...tool.permissions],
          argumentsHash,
          summary,
          expiresAt: new Date(nowMs() + ttlMs).toISOString(),
        });
      }
      throw error;
    }
  }

  function decide(
    id: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    channel?: ApprovalChannel,
  ): ApprovalDecisionResult {
    return notFoundAsValue(() => deps.approvals.decide(id, decision, actor, channel));
  }

  function verifyForExecution(id: string, toolId: string, input: JsonValue): ApprovalVerification {
    try {
      return verify(id, toolId, input);
    } catch (error) {
      // A corrupt row has its own reason (never "not found", never "verified"). Only the class is
      // known here: no value is read or logged. Any other fault propagates.
      if (error instanceof CorruptRowError) return { ok: false, reason: "record_unreadable" };
      if (error instanceof RepositoryError && error.code === "approval_not_found") {
        return { ok: false, reason: "not_found" };
      }
      if (error instanceof RepositoryError && error.code === "invalid_approval") {
        return { ok: false, reason: "not_found" };
      }
      throw error;
    }
  }

  function verify(id: string, toolId: string, input: JsonValue): ApprovalVerification {
    const approval = deps.approvals.get(id);
    if (approval === null) return { ok: false, reason: "not_found" };
    const argumentsHash = hashOf(toolId, input);
    if (argumentsHash === undefined) return { ok: false, reason: "invalid_input" };
    // Constant-time compare of the recomputed hash with the stored one.
    if (approval.toolId !== toolId) return { ok: false, reason: "tool_mismatch" };
    if (!toolCallHashesEqual(argumentsHash, approval.argumentsHash)) {
      return { ok: false, reason: "arguments_mismatch" };
    }
    if (approval.status !== "approved") {
      return { ok: false, reason: STATUS_FAILURE[approval.status] ?? "pending" };
    }
    // Expiry is checked here even if `expireDue` has not run.
    if (Date.parse(approval.expiresAt) <= nowMs()) {
      deps.approvals.expire(approval.id);
      return { ok: false, reason: "expired" };
    }
    const tool = deps.tools.get(toolId);
    if (tool === undefined) return { ok: false, reason: "tool_unknown" };
    if (!tool.enabled) return { ok: false, reason: "tool_disabled" };
    if (!samePermissions(tool.permissions, approval.toolPermissions)) {
      return { ok: false, reason: "permissions_changed" };
    }
    return { ok: true, approval, argumentsHash };
  }

  function consumeForExecution(
    id: string,
    call: ApprovalCall,
    execution: Pick<NewToolExecution, "id" | "idempotencyKey" | "policy">,
  ): ApprovalConsumption {
    const verification = verifyForExecution(id, call.toolId, call.input);
    if (!verification.ok) return { outcome: "refused", reason: verification.reason };
    const result = deps.approvals.consumeAndBeginExecution({
      approvalId: id,
      toolId: call.toolId,
      argumentsHash: verification.argumentsHash,
      execution: {
        id: execution.id,
        runId: call.runId,
        idempotencyKey: execution.idempotencyKey,
        toolId: call.toolId,
        argumentsHash: verification.argumentsHash,
        ...(execution.policy === undefined ? {} : { policy: execution.policy }),
      },
    });
    if (result.outcome === "consumed") {
      return { outcome: "consumed", approval: result.approval, execution: result.execution };
    }
    // `not_approved` carries the stored status, so a consumed or revoked approval is reported as such.
    const reason =
      result.reason === "not_approved"
        ? (STATUS_FAILURE[result.actualStatus ?? "pending"] ?? "pending")
        : CONSUME_REFUSAL_FAILURE[result.reason];
    return { outcome: "refused", reason };
  }

  function revoke(id: string): ApprovalDecisionResult {
    return notFoundAsValue(() => deps.approvals.revoke(id));
  }

  function expireDue(): readonly string[] {
    return deps.approvals.expireDue();
  }

  return { request, decide, verifyForExecution, consumeForExecution, revoke, expireDue };
}
