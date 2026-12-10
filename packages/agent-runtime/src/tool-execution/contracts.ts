import type {
  AuditSink,
  Clock,
  IdGenerator,
  JsonObject,
  Permission,
  PolicyOutcome,
  ToolCall,
  ToolExecutionOutcome,
  ToolExecutionRepository,
  ToolRejectionReason,
  ToolResultMessage,
} from "@anton/domain";
import type { ApprovalGate, PendingApproval } from "./approval-gate.js";
import type {
  ToolCatalog,
  ToolImplementation,
  ToolInputIssue,
  ToolLogger,
  ToolMetadata,
  ValidatedInput,
} from "@anton/tool-registry";

/** Cap on one result sent back to the model. Longer text is cut and marked. */
export const DEFAULT_MAX_RESULT_CHARS = 20_000;
/** Cap on all results of one run, so many small calls cannot fill the context. */
export const DEFAULT_RUN_RESULT_BUDGET_CHARS = 200_000;

/** Characters of tool output the run may still send to the model. One per run. */
export interface ResultBudget {
  remaining(): number;
  /** Counts `characters` against the budget. Never goes below zero. */
  consume(characters: number): void;
}

/** What the loop (P3-04) knows about one requested call. */
export interface ToolCallScope {
  readonly runId: string;
  readonly conversationId: string;
  /** Integer >= 1, counted per run, never reused. The idempotency key is built from it. */
  readonly callOrdinal: number;
  readonly signal: AbortSignal;
  /** The tool IDs this turn offered to the model. A name outside it is `unknown_tool`. */
  readonly offeredToolIds: ReadonlySet<string>;
  readonly grantedPermissions: ReadonlySet<Permission>;
  readonly resultBudget: ResultBudget;
  /**
   * True only for the one call the run was paused for and resumed on (P5-03, ADR-0039). Set by the
   * loop from persisted state, never from anything the model said. The pipeline then looks up the
   * approval for exactly this call instead of asking for a new one.
   */
  readonly resumedFromApproval?: boolean;
}

/** The call needs the user's decision. Nothing ran and no execution row exists yet (ADR-0038). */
export interface ToolAwaitingApproval {
  readonly awaitingApproval: PendingApproval;
  readonly callOrdinal: number;
}

export function isAwaitingApproval(
  result: ToolExecutionResult | ToolAwaitingApproval,
): result is ToolAwaitingApproval {
  return "awaitingApproval" in result;
}

export interface ToolExecutionResult {
  /** The persisted record of this call. */
  readonly executionId: string;
  readonly outcome: ToolExecutionOutcome;
  /** Safe text for the model: framed as untrusted data, never an internal error detail. */
  readonly message: ToolResultMessage;
}

/** One guarded path for every tool call, native or MCP. Never throws for a bad call. */
export interface ToolExecutor {
  /**
   * Resolves to a result for every outcome a model can cause or recover from. Rejects with
   * `ToolPipelineError` only when the application itself cannot continue (for example the
   * intent record could not be stored): no tool has run in that case.
   */
  execute(call: ToolCall, scope: ToolCallScope): Promise<ToolExecutionResult>;
  /**
   * Like `execute`, except that a call policy sent to approval pauses instead of being a hard
   * stop: it resolves to `ToolAwaitingApproval` (or, for the resumed call, to the result of the
   * approved, declined or expired call). Without an approval gate it behaves like `execute`.
   */
  executeOrPause(
    call: ToolCall,
    scope: ToolCallScope,
  ): Promise<ToolExecutionResult | ToolAwaitingApproval>;
}

export type ToolPipelineErrorCode = "intent_not_recorded";

// Fixed text: tool names, arguments and storage errors never end up in a message.
const PIPELINE_ERROR_MESSAGES: Record<ToolPipelineErrorCode, string> = {
  intent_not_recorded: "The tool call could not be recorded, so it was not run.",
};

/** An infrastructure fault before execution. The loop treats it as a failed run. */
export class ToolPipelineError extends Error {
  readonly code: ToolPipelineErrorCode;

  constructor(code: ToolPipelineErrorCode) {
    super(PIPELINE_ERROR_MESSAGES[code]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

export interface PolicyQuery {
  readonly tool: ToolMetadata;
  readonly input: JsonObject;
  readonly argumentsHash: string;
  readonly runId: string;
  readonly conversationId: string;
}

/**
 * The policy decision point (P5-01, ADR-0037). The pipeline treats anything that is not exactly a
 * known decision with a known reason code as a denial. `PolicyEngine` from `@anton/policy` fits
 * this shape, and the composition root passes it in.
 */
export interface PolicyGate {
  evaluate(query: PolicyQuery): PolicyOutcome | Promise<PolicyOutcome>;
}

/** Schedules `callback` once after `delayMs` and returns a function that cancels it. */
export type Scheduler = (callback: () => void, delayMs: number) => () => void;

/** What the check steps know about a call so far. Each step returns a new draft. */
export interface ExecutionDraft {
  readonly call: ToolCall;
  readonly scope: ToolCallScope;
  readonly tool?: ToolMetadata;
  /** The implementation that parsed the arguments: only it can run the validated input. */
  readonly implementation?: ToolImplementation;
  /** What `parseInput` produced, held until the final guard wraps it as single-use. */
  readonly validated?: ValidatedInput;
  /** The same value as `validated`, read as JSON for policy and hashing. */
  readonly input?: JsonObject;
  readonly argumentsHash?: string;
  /** Set by the policy step when it allowed the call. The intent row stores it. */
  readonly policy?: PolicyOutcome;
  /**
   * True when the tool needs a permission the run does not hold in general (`files.write`,
   * `memory.write`) that only a consumed approval for this exact call can supply. A call that
   * policy ALLOWS in this state is denied: a grant is not an approval (ADR-0037, ADR-0039).
   */
  readonly pendingGrant?: boolean;
  /** Set only by the approval step once the approval for this exact call stood `approved`. */
  readonly approvalId?: string;
}

/** Chain of Responsibility: a step lets the call continue or refuses it. */
export type StepResult =
  | { readonly kind: "continue"; readonly draft: ExecutionDraft }
  | {
      readonly kind: "reject";
      readonly reason: ToolRejectionReason;
      readonly issues?: readonly ToolInputIssue[];
      /** Set by the policy step: what was decided, stored with the rejection row. */
      readonly policy?: PolicyOutcome;
    };

export type Step = (draft: ExecutionDraft) => StepResult | Promise<StepResult>;

export interface ToolExecutorDeps {
  readonly catalog: ToolCatalog;
  readonly executions: ToolExecutionRepository;
  readonly policy: PolicyGate;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: ToolLogger;
  readonly scheduler: Scheduler;
  /** Defaults to `DEFAULT_MAX_RESULT_CHARS`. */
  readonly maxResultChars?: number;
  /** Absent: `require_approval` is a hard stop and no permission can be granted per call. */
  readonly approvals?: ApprovalGate;
  /** The audit trail (P5-05, ADR-0041). Absent: nothing is audited. */
  readonly audit?: AuditSink;
}
