import type { AgentLimits, Redactor, ToolExecutor, ToolSelector } from "@anton/agent-runtime";
import type {
  AuditSink,
  ChatRepositories,
  Clock,
  EventBus,
  IdGenerator,
  Permission,
} from "@anton/domain";
import type { ModelProvider } from "@anton/model-providers";
import type { ToolCatalog } from "@anton/tool-registry";
import type { Logger } from "../logging/logger.js";
import type { RetrievalSettings } from "./retrieval-for-run.js";

/** Runs `callback` once after `delayMs`. The returned function cancels it and is safe to call twice. */
export type ScheduleTimeout = (callback: () => void, delayMs: number) => () => void;

/** The assistant behavior text and the id of its version, which goes into logs and metadata. */
export interface SystemPrompt {
  readonly text: string;
  readonly versionId: string;
}

export interface ChatServiceDeps {
  readonly provider: ModelProvider;
  readonly systemPrompt: SystemPrompt;
  readonly repositories: ChatRepositories;
  readonly bus: EventBus;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  /** The configured model, stored on every run. Null when none is known, such as the dev fake. */
  readonly modelId?: string | null;
  /** Arms the total run deadline. Defaults to a real, unref'd timer. */
  readonly scheduleTimeout?: ScheduleTimeout;
  /** Delays a transient model retry. Separate from the deadline timer. Defaults to a real timer. */
  readonly scheduleRetry?: ScheduleTimeout;
  /** Tools and their guarded executor. Both absent means no tools: one model call per run (P2). */
  readonly toolCatalog?: ToolCatalog;
  readonly toolExecutor?: ToolExecutor;
  readonly agentLimits?: AgentLimits;
  /** Telemetry audit sink for the loop (P5-05). */
  readonly audit?: AuditSink;
  /** Characters of tool output one run may send to the model. Defaults to the pipeline's budget. */
  readonly runResultBudgetChars?: number;
  /** Permissions granted to every run. Defaults to none (empty until P5). */
  readonly grantedPermissions?: ReadonlySet<Permission>;
  /**
   * What the model may be offered: the grant plus the permissions only an approved call can hold
   * (ADR-0039). Offering is not running. Defaults to `grantedPermissions`.
   */
  readonly offerablePermissions?: ReadonlySet<Permission>;
  /**
   * Told once a run has paused for an approval (P7-05). Ids only: the summary and the arguments
   * never leave. A throw is contained and logged by the caller.
   */
  readonly onApprovalRequired?: (info: {
    readonly approvalId: string;
    readonly toolId: string;
  }) => void;
  /** Reads and cancels the approvals of a paused run. Absent: runs never pause. */
  readonly approvalControl?: ApprovalControl;
  /** Estimated input tokens the context builder aims for (P3-05). */
  readonly contextBudgetTokens: number;
  /**
   * Masks secrets in every outgoing request. Required, with no default: a forgotten redactor
   * would send raw text, so the composition root must choose one.
   */
  readonly redactor: Redactor;
  /** Chooses the tools offered per request. Not used yet (P3-06). */
  readonly toolSelector?: ToolSelector;
  /** Retrieval into context (P4-08). Absent: never retrieves, and the context holds no retrieval text. */
  readonly retrieval?: RetrievalSettings;
}

export interface SendMessageInput {
  readonly conversationId: string;
  /** Unvalidated: the use case validates it at its boundary. */
  readonly text: unknown;
}

/** What the chat service needs from the approval layer to cancel a paused run. */
export interface ApprovalControl {
  /** Revokes every open approval of the run and returns the ids that changed. */
  revokeOpen(runId: string): readonly string[];
  /** Moves overdue approvals to expired, so a run waiting on one can be resumed with "expired". */
  expireDue(): readonly string[];
}

export interface ResumeRunResult {
  readonly outcome: "resumed" | "not_resumable";
  /** Why not: fixed codes, never content. */
  readonly reason?:
    "not_found" | "not_awaiting" | "still_pending" | "busy" | "shutting_down" | "unreadable";
}

export interface CancelRunResult {
  readonly outcome: "cancel_requested" | "not_active";
}

export interface ChatService {
  /** Throws `SendMessageError` before any run starts. Otherwise answers at once and runs in the background. */
  sendMessage(input: SendMessageInput): { readonly runId: string };
  cancelRun(runId: string): CancelRunResult;
  /**
   * Continues a run paused for approval, after its approval was decided or expired. Idempotent
   * and race-safe: the first caller wins a compare-and-swap of the run state, every other caller
   * gets `not_resumable`. The model can never reach it (ADR-0039).
   */
  resumeRun(runId: string): ResumeRunResult;
  /** Read only. Null when the conversation has no run. A run being cancelled still counts. */
  activeRunId(conversationId: string): string | null;
  /** Refuses new sends, aborts active runs and resolves when all of them have settled. */
  shutdown(): Promise<void>;
}

/** The factory result also exposes `whenIdle`, for tests and shutdown only. */
export type ChatServiceWithIdle = ChatService & { whenIdle(): Promise<void> };
