import { SIDE_EFFECT_PERMISSIONS, toolResultMessage } from "@anton/domain";
import type {
  PolicyOutcome,
  ToolCall,
  ToolExecutionFinish,
  ToolExecutionOutcome,
  ToolFailureCode,
  ToolRejectionReason,
} from "@anton/domain";
import type { ToolInputIssue, ToolLogger, ToolMetadata } from "@anton/tool-registry";
import type { Permission } from "@anton/domain";
import type { ApprovalGateCall } from "./approval-gate.js";
import type {
  ExecutionDraft,
  Step,
  ToolAwaitingApproval,
  ToolCallScope,
  ToolExecutionResult,
  ToolExecutor,
  ToolExecutorDeps,
} from "./contracts.js";
import { DEFAULT_MAX_RESULT_CHARS } from "./contracts.js";
import { readErrorClass } from "./error-class.js";
import { runToolWithLimits } from "./execute-with-limits.js";
import type { LimitedExecutionResult, RunToolWithLimitsArgs } from "./execute-with-limits.js";
import { frameToolResult } from "./frame-tool-result.js";
import { CANCELLED_TEXT, FAILED_TEXT, TIMED_OUT_TEXT, rejectionText } from "./rejection-texts.js";
import type { RejectionTextInput } from "./rejection-texts.js";
import { runSteps } from "./run-steps.js";
import { checkEnabled } from "./steps/check-enabled.js";
import { createCheckPermissionsStep } from "./steps/check-permissions.js";
import { createEvaluatePolicyStep } from "./steps/evaluate-policy.js";
import { idempotencyKeyFor, runFinalGuard } from "./steps/final-guard.js";
import { parseArguments } from "./steps/parse-arguments.js";
import { createResolveToolStep } from "./steps/resolve-tool.js";
import { recordTerminalCall } from "./terminal-recorder.js";

export interface ToolExecutorOptions {
  /** A seam for tests that need a scripted execution. Defaults to the real one. */
  readonly runLimited?: typeof runToolWithLimits;
  /**
   * Permissions the run does not hold in general but one approved call may hold for itself
   * (`files.write`, `memory.write`, ADR-0039). Only effective together with `deps.approvals`:
   * without an approval gate nothing can supply them, so such a tool stays `permission_denied`.
   */
  readonly perCallGrantablePermissions?: ReadonlySet<Permission>;
}

type Mode = "hard_stop" | "pause";

const LOG_REJECTED = "Tool call rejected";
const LOG_FINISHED = "Tool call finished";
const LOG_NOT_RECORDED = "Tool outcome could not be stored";
const LOG_STALE = "Tool outcome arrived after the record was settled";

/** The model-visible half of a result, plus what the audit row stores. */
interface SettledCall {
  readonly outcome: ToolExecutionOutcome;
  readonly text: string;
  readonly isError: boolean;
}

const SIDE_EFFECT_PERMISSION_SET: ReadonlySet<string> = new Set(SIDE_EFFECT_PERMISSIONS);

/**
 * Facade over the whole path of a tool call (ADR-0022). Checks run as a Chain of Responsibility
 * (`runSteps`). The final guard and the start of execution form one synchronous stretch.
 */
export function createToolExecutor(
  deps: ToolExecutorDeps,
  options: ToolExecutorOptions = {},
): ToolExecutor {
  const runLimited = options.runLimited ?? runToolWithLimits;
  const maxResultChars = deps.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  // Without a gate nothing can supply a permission per call, so the list is ignored.
  const perCallGrantable =
    deps.approvals === undefined
      ? new Set<Permission>()
      : (options.perCallGrantablePermissions ?? new Set<Permission>());
  // The approval step is not in this list: a `require_approval` outcome comes back from the policy
  // step as a rejection and `resolveApproval` below decides what it means (pause, approved call,
  // declined, expired, or the hard stop).
  const steps: readonly Step[] = [
    createResolveToolStep(deps.catalog),
    parseArguments,
    checkEnabled,
    createCheckPermissionsStep(perCallGrantable),
    createEvaluatePolicyStep({
      policy: deps.policy,
      logger: deps.logger,
      ...(deps.audit === undefined ? {} : { audit: deps.audit }),
    }),
  ];

  function execute(call: ToolCall, scope: ToolCallScope): Promise<ToolExecutionResult> {
    return run(call, scope, "hard_stop").then(requireResult);
  }

  function executeOrPause(
    call: ToolCall,
    scope: ToolCallScope,
  ): Promise<ToolExecutionResult | ToolAwaitingApproval> {
    return run(call, scope, "pause");
  }

  async function run(
    call: ToolCall,
    scope: ToolCallScope,
    mode: Mode,
  ): Promise<ToolExecutionResult | ToolAwaitingApproval> {
    const startedAt = deps.clock.now().getTime();
    const idempotencyKey = idempotencyKeyFor(scope.runId, scope.callOrdinal);
    const checked = await runSteps(steps, { call, scope });
    let draft: ExecutionDraft;
    if (checked.kind === "reject") {
      const approval = resolveApproval(call, scope, idempotencyKey, checked, mode);
      if (approval.kind === "answer") return approval.result;
      draft = approval.draft;
    } else {
      draft = checked.draft;
    }

    // No `await` from here to `runLimited`: the late `enabled` re-check must stay adjacent to
    // the start of the tool (ADR-0021). `runLimited` starts `execute` synchronously.
    const guard = runFinalGuard(deps, draft);
    if (guard.kind === "rejected") {
      return answerRejected(call, guard.executionId, guard.reason, draft);
    }
    if (guard.kind === "cancelled") {
      return settleNotStarted(call, guard.executionId, draft, startedAt);
    }
    const { tool, implementation } = draft;
    if (tool === undefined || implementation === undefined) {
      throw new Error("The final guard passed a draft without a tool.");
    }
    const limited = startTool({
      implementation,
      input: guard.input,
      runId: scope.runId,
      conversationId: scope.conversationId,
      logger: deps.logger,
      clock: deps.clock,
      timeoutMs: tool.timeoutMs,
      signal: scope.signal,
      scheduler: deps.scheduler,
      logFields: { executionId: guard.executionId, toolId: tool.id },
    });
    return finishCall(
      call,
      scope,
      guard.executionId,
      tool,
      await limited,
      startedAt,
      draft.approvalId,
    );
  }

  /**
   * What a policy rejection means (ADR-0039). Everything except `require_approval` is a plain
   * rejection. A `require_approval` call pauses (a new approval, in `pause` mode), runs (the
   * resumed call whose approval stands approved: it continues to the final guard, which consumes
   * the approval in place of `begin`), or is refused with a fixed text (declined, expired, or the
   * hard stop when no approval can exist). The approval is looked up for exactly this tool and
   * these parsed arguments by the gate: the model supplies nothing that picks it.
   */
  function resolveApproval(
    call: ToolCall,
    scope: ToolCallScope,
    idempotencyKey: string,
    checked: Extract<Awaited<ReturnType<typeof runSteps>>, { kind: "reject" }>,
    mode: Mode,
  ):
    | { kind: "answer"; result: ToolExecutionResult | ToolAwaitingApproval }
    | {
        kind: "continue";
        draft: ExecutionDraft;
      } {
    const plain = (approval?: "declined" | "expired") => ({
      kind: "answer" as const,
      result: rejectCall(call, scope, idempotencyKey, checked.draft, {
        reason: checked.reason,
        issues: checked.issues,
        policy: checked.policy,
        approval,
      }),
    });
    const gate = deps.approvals;
    const { tool, input } = checked.draft;
    if (
      gate === undefined ||
      checked.reason !== "policy_denied" ||
      checked.policy?.decision !== "require_approval" ||
      tool === undefined ||
      input === undefined
    ) {
      return plain();
    }
    const approvalCall: ApprovalGateCall = { runId: scope.runId, toolId: tool.id, input };

    if (scope.resumedFromApproval === true) {
      const found = gate.lookup(approvalCall);
      if (found === undefined) return plain();
      switch (found.standing) {
        case "approved":
          return {
            kind: "continue",
            draft: {
              ...checked.draft,
              policy: checked.policy,
              approvalId: found.approval.approvalId,
            },
          };
        case "declined":
        case "expired":
          return plain(found.standing);
        case "pending":
        case "invalid":
          // Not decided yet, or no longer usable: the call does not run and no detail is given.
          return plain();
      }
    }
    if (mode === "hard_stop") return plain();
    const requested = gate.request(approvalCall);
    if (requested.kind === "refused") return plain();
    return {
      kind: "answer",
      result: { awaitingApproval: requested.approval, callOrdinal: scope.callOrdinal },
    };
  }

  /** Calls `runLimited` synchronously, so the tool starts in the same tick as the final guard. */
  function startTool(args: RunToolWithLimitsArgs): Promise<LimitedExecutionResult> {
    return runLimited(args).catch(
      // `runLimited` promises never to reject. If it does, the tool may have run: report failure.
      (error: unknown): LimitedExecutionResult => ({
        kind: "threw",
        errorClass: readErrorClass(error),
      }),
    );
  }

  function rejectCall(
    call: ToolCall,
    scope: ToolCallScope,
    idempotencyKey: string,
    draft: ExecutionDraft,
    refusal: {
      readonly reason: ToolRejectionReason;
      readonly issues: readonly ToolInputIssue[] | undefined;
      readonly policy: PolicyOutcome | undefined;
      readonly approval?: RejectionTextInput["approval"] | undefined;
    },
  ): ToolExecutionResult {
    const { reason, issues, policy, approval } = refusal;
    const executionId = deps.ids.next("exec");
    const recorded = recordTerminalCall(deps.executions, {
      id: executionId,
      runId: scope.runId,
      idempotencyKey,
      toolId: draft.tool?.id ?? null,
      argumentsHash: draft.argumentsHash ?? null,
      outcome: { status: "rejected", reason },
      ...(policy === undefined ? {} : { policy }),
    });
    if (recorded.kind === "duplicate") {
      return answerRejected(call, executionId, "duplicate_call", draft);
    }
    logRejected(deps.logger, scope, executionId, draft, reason);
    const text = rejectionText({
      reason,
      ...(draft.tool === undefined ? {} : { toolId: draft.tool.id }),
      ...(issues === undefined ? {} : { issues }),
      ...(policy === undefined ? {} : { policy }),
      ...(approval === undefined ? {} : { approval }),
    });
    return toResult(call, executionId, {
      outcome: { status: "rejected", reason },
      text,
      isError: true,
    });
  }

  /** The key already had a row, so nothing is written and the call never runs. */
  function answerRejected(
    call: ToolCall,
    executionId: string,
    reason: ToolRejectionReason,
    draft: ExecutionDraft,
  ): ToolExecutionResult {
    logRejected(deps.logger, draft.scope, executionId, draft, reason);
    return toResult(call, executionId, {
      outcome: { status: "rejected", reason },
      text: rejectionText({
        reason,
        ...(draft.tool === undefined ? {} : { toolId: draft.tool.id }),
      }),
      isError: true,
    });
  }

  function settleNotStarted(
    call: ToolCall,
    executionId: string,
    draft: ExecutionDraft,
    startedAt: number,
  ): ToolExecutionResult {
    logFinished(
      deps.logger,
      draft.scope,
      executionId,
      draft.tool?.id,
      "cancelled",
      undefined,
      durationSince(startedAt),
    );
    return toResult(call, executionId, {
      outcome: { status: "cancelled" },
      text: CANCELLED_TEXT,
      isError: true,
    });
  }

  function durationSince(startedAt: number): number {
    return deps.clock.now().getTime() - startedAt;
  }

  function finishCall(
    call: ToolCall,
    scope: ToolCallScope,
    executionId: string,
    tool: ToolMetadata,
    limited: LimitedExecutionResult,
    startedAt: number,
    approvalId: string | undefined,
  ): ToolExecutionResult {
    const toolId = tool.id;
    const settled = settle(limited, toolId, scope);
    persistOutcome(scope, executionId, toolId, settled.outcome);
    auditSideEffect(scope, executionId, tool, settled.outcome.status, approvalId);
    const code = settled.outcome.status === "failed" ? settled.outcome.code : undefined;
    logFinished(
      deps.logger,
      scope,
      executionId,
      toolId,
      settled.outcome.status,
      code,
      durationSince(startedAt),
    );
    return toResult(call, executionId, settled);
  }

  function settle(
    limited: LimitedExecutionResult,
    toolId: string,
    scope: ToolCallScope,
  ): SettledCall {
    switch (limited.kind) {
      case "value":
        return settleValue(limited, toolId, scope);
      case "threw":
        return failed("tool_threw");
      case "output_error":
        return failed(limited.reason);
      case "timed_out":
        return { outcome: { status: "timed_out" }, text: TIMED_OUT_TEXT, isError: true };
      case "cancelled":
        return { outcome: { status: "cancelled" }, text: CANCELLED_TEXT, isError: true };
    }
  }

  function settleValue(
    limited: Extract<LimitedExecutionResult, { kind: "value" }>,
    toolId: string,
    scope: ToolCallScope,
  ): SettledCall {
    try {
      const framed = frameToolResult({
        toolId,
        value: limited.value,
        maxResultChars,
        budget: scope.resultBudget,
      });
      return {
        outcome: {
          status: "succeeded",
          resultChars: framed.text.length,
          truncated: framed.truncated,
        },
        text: framed.text,
        isError: false,
      };
    } catch {
      // The value could not be serialized (the tool returned something that is not plain JSON).
      return failed("output_not_json");
    }
  }

  /** What a tool that changes something outside Anton did. Telemetry: never throws. */
  function auditSideEffect(
    scope: ToolCallScope,
    executionId: string,
    tool: ToolMetadata,
    status: ToolExecutionOutcome["status"],
    approvalId: string | undefined,
  ): void {
    if (!tool.permissions.some((permission) => SIDE_EFFECT_PERMISSION_SET.has(permission))) {
      return;
    }
    deps.audit?.recordTelemetry({
      type: "side_effect.outcome",
      actor: "system",
      resourceType: "tool_execution",
      resourceId: executionId,
      runId: scope.runId,
      metadata: {
        toolId: tool.id,
        status,
        ...(approvalId === undefined ? {} : { approvalId }),
      },
    });
  }

  /** Never throws: a failed write must not hide an effect that already happened. */
  function persistOutcome(
    scope: ToolCallScope,
    executionId: string,
    toolId: string,
    outcome: ToolExecutionOutcome,
  ): void {
    if (outcome.status === "rejected") return;
    const finish: ToolExecutionFinish = outcome;
    try {
      const completion = deps.executions.complete(executionId, finish);
      if (completion.outcome === "stale") {
        deps.logger.warn(
          { runId: scope.runId, executionId, toolId, actualStatus: completion.actualStatus },
          LOG_STALE,
        );
      }
    } catch (error) {
      deps.logger.error(
        { runId: scope.runId, executionId, toolId, errorClass: readErrorClass(error) },
        LOG_NOT_RECORDED,
      );
    }
  }

  return { execute, executeOrPause };
}

/** `execute` never pauses: a pause result there is a bug in the mode handling. */
function requireResult(result: ToolExecutionResult | ToolAwaitingApproval): ToolExecutionResult {
  if ("awaitingApproval" in result) throw new Error("A hard-stop execution cannot pause.");
  return result;
}

function failed(code: ToolFailureCode): SettledCall {
  return { outcome: { status: "failed", code }, text: FAILED_TEXT, isError: true };
}

function toResult(call: ToolCall, executionId: string, settled: SettledCall): ToolExecutionResult {
  return {
    executionId,
    outcome: settled.outcome,
    message: toolResultMessage(call.id, settled.text, settled.isError),
  };
}

function logRejected(
  logger: ToolLogger,
  scope: ToolCallScope,
  executionId: string,
  draft: ExecutionDraft,
  reason: ToolRejectionReason,
): void {
  logger.info(
    {
      runId: scope.runId,
      executionId,
      status: "rejected",
      code: reason,
      ...(draft.tool === undefined ? {} : { toolId: draft.tool.id }),
    },
    LOG_REJECTED,
  );
}

function logFinished(
  logger: ToolLogger,
  scope: ToolCallScope,
  executionId: string,
  toolId: string | undefined,
  status: string,
  code: string | undefined,
  durationMs: number,
): void {
  logger.info(
    {
      runId: scope.runId,
      executionId,
      status,
      durationMs,
      ...(toolId === undefined ? {} : { toolId }),
      ...(code === undefined ? {} : { code }),
    },
    LOG_FINISHED,
  );
}
