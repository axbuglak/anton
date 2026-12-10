import type {
  AuditSink,
  Clock,
  Permission,
  RiskLevel,
  RunError,
  RunStatus,
  RunTransitionReason,
  ToolCall,
  ToolExecutionOutcome,
  ToolResultMessage,
  Usage,
} from "@anton/domain";
import type { ModelRequest } from "@anton/model-providers";
import type { ToolCatalog, ToolLogger } from "@anton/tool-registry";
import type { Redactor } from "../context/types.js";
import type { ToolSelector } from "../discovery/types.js";
import type { Scheduler, ToolExecutor } from "../tool-execution/contracts.js";
import type { AgentLimits } from "./limits.js";

/** What one model call came to. The turn adapter owns streaming, deltas and text persistence. */
export type ModelTurnResult =
  | {
      readonly kind: "answer";
      readonly text: string;
      readonly finishReason: "stop" | "length";
      readonly usage: Usage | null;
    }
  | {
      readonly kind: "tool_calls";
      readonly text: string;
      readonly toolCalls: readonly ToolCall[];
      readonly usage: Usage | null;
    }
  | {
      readonly kind: "failed";
      readonly text: string;
      readonly error: RunError;
      /** True when text already reached the client, so the call must not be retried. */
      readonly producedOutput: boolean;
      readonly usage: Usage | null;
    }
  | { readonly kind: "cancelled"; readonly text: string };

/** One streamed model call into the open assistant message `messageId` (Strategy: injected). */
export interface ModelTurn {
  run(args: {
    readonly request: ModelRequest;
    readonly signal: AbortSignal;
    readonly messageId: string;
  }): Promise<ModelTurnResult>;
}

export interface ToolRoundMeta {
  /** 1 for the first model call of the run. */
  readonly round: number;
  readonly usage: Usage | null;
}

export interface ToolResultMeta {
  readonly executionId: string;
  readonly callOrdinal: number;
  readonly status: ToolExecutionOutcome["status"];
}

/** Persistence of the conversation transcript, in order. Implemented by the server. */
export interface TranscriptPort {
  /** Opens a streaming assistant message for the next round and returns its id. */
  openAssistantMessage(): string;
  /** Settles the open message as a tool round: its text plus the calls it requested. */
  completeToolRound(
    messageId: string,
    text: string,
    toolCalls: readonly ToolCall[],
    meta: ToolRoundMeta,
  ): void;
  appendToolResult(message: ToolResultMessage, meta: ToolResultMeta): void;
}

/** The run state machine as the loop sees it. Throws on an illegal move (a programming error). */
export interface RunStatePort {
  advance(next: RunStatus, reason: RunTransitionReason): void;
}

export interface ToolRequestedPayload {
  readonly messageId: string;
  readonly callOrdinal: number;
  readonly toolId: string | null;
}

export interface ToolStartedPayload {
  readonly callOrdinal: number;
  readonly toolId: string | null;
}

export interface ToolCompletedPayload {
  readonly callOrdinal: number;
  readonly toolId: string | null;
  readonly executionId: string;
  readonly durationMs: number;
  readonly outcome: ToolExecutionOutcome;
}

export interface ApprovalRequiredPayload {
  readonly approvalId: string;
  readonly callOrdinal: number;
  readonly toolId: string;
  readonly risk: RiskLevel;
  /** Untrusted display text derived from model arguments. */
  readonly summary: string;
  readonly expiresAt: string;
}

/** Events the loop emits itself. Deltas and terminal events belong to the turn and the server. */
export interface LoopEvents {
  /** The full text of a settled assistant message (the final answer or a tool round). */
  assistantMessage(messageId: string, text: string): void;
  toolRequested(payload: ToolRequestedPayload): void;
  toolStarted(payload: ToolStartedPayload): void;
  toolCompleted(payload: ToolCompletedPayload): void;
  /** The run paused for a decision. Published after the run state was persisted. */
  approvalRequired(payload: ApprovalRequiredPayload): void;
}

export interface AgentLoopDeps {
  readonly turn: ModelTurn;
  readonly catalog: Pick<ToolCatalog, "get" | "listForModel">;
  readonly executor: ToolExecutor;
  readonly transcript: TranscriptPort;
  readonly runState: RunStatePort;
  readonly events: LoopEvents;
  readonly clock: Clock;
  /** Used for the transient-retry delay only. */
  readonly schedule: Scheduler;
  readonly limits: AgentLimits;
  /** The set every `ToolCallScope` carries: what the run holds in general. */
  readonly grantedPermissions: ReadonlySet<Permission>;
  /**
   * What the model may be OFFERED: `grantedPermissions` plus the permissions only an approved call
   * can hold (`files.write`, `memory.write`). Offering a tool is not running it: the pipeline
   * still denies it without an approval (ADR-0039). Defaults to `grantedPermissions`.
   */
  readonly offerablePermissions?: ReadonlySet<Permission>;
  readonly logger: ToolLogger;
  /** Telemetry only: a model retry is audited by code (ADR-0041). Absent: nothing is audited. */
  readonly audit?: AuditSink;
  /** Applied to every outgoing model request, every round (P3-05). The one redaction choke point. */
  readonly redactor: Redactor;
  /** Chooses the tools offered per request. Absent: not used yet (P3-06). */
  readonly toolSelector?: ToolSelector;
  /** Defaults to `DEFAULT_RUN_RESULT_BUDGET_CHARS`. */
  readonly resultBudgetChars?: number;
  /**
   * Cap on the final text of a limit stop (round text plus notice), in UTF-16 units. Defaults to
   * `DEFAULT_MAX_TEXT_CHARS`, the length the event contract accepts for one assistant message.
   */
  readonly maxTextChars?: number;
}
