import type { Message, RunError, ToolCall, Usage } from "@anton/domain";
import type { ResultBudget } from "../tool-execution/contracts.js";
import type { LimitKind } from "./limits.js";

/**
 * Where a paused run picks up (P5-03, ADR-0039). Everything here is rebuilt by the server from
 * persisted messages and tool executions, never held in memory across the pause. `runAgent` with
 * this field is the SAME entry point as a fresh run: it first finishes the paused round, then
 * enters the usual loop.
 */
export interface ResumeState {
  /** The settled assistant message of the round the run paused in. */
  readonly roundMessageId: string;
  /**
   * The calls of that round without a stored result, in order. The first is the call the run
   * paused on: it is the only call that runs on an approval.
   */
  readonly pendingCalls: readonly ToolCall[];
  /** Tool rounds finished before the paused one. */
  readonly roundsDone: number;
  /** Executions recorded for the run so far. The next call ordinal is this plus one. */
  readonly executionsRecorded: number;
  /** Usage the provider reported before the pause, summed from the stored rounds. */
  readonly usage: Usage | null;
}

export interface AgentRunInput {
  readonly runId: string;
  readonly conversationId: string;
  /** The history sent to the model in round 1. Later rounds extend it inside the loop. */
  readonly messages: readonly Message[];
  /** The user message that started the run, as plain text. Input of tool discovery. */
  readonly userText: string;
  /** The run's own signal: cancel, shutdown and the server deadline all abort it. */
  readonly signal: AbortSignal;
  /** Epoch ms the wall-clock limit counts from (`clock.now()` at run start). */
  readonly startedAtMs: number;
  /**
   * The streaming placeholder `prepareRun` already opened for round 1. For a resumed run it is
   * the settled round message and nothing is streaming (`resume` is set).
   */
  readonly initialMessageId: string;
  /** Set when the run continues after an approval decision. */
  readonly resume?: ResumeState;
}

/** The run paused for a decision. Not an end: the server keeps the run `awaiting_approval`. */
export interface AwaitingApprovalOutcome {
  readonly kind: "awaiting_approval";
  readonly approvalId: string;
}

/**
 * How a run ended, for the server to settle. `completed` also covers a limit stop: `text` then
 * holds the model's last words plus the limit notice, and `limit` names the cause.
 */
export type EndedOutcome =
  | {
      readonly kind: "completed";
      readonly text: string;
      readonly finishReason: "stop" | "length";
      readonly usage: Usage | null;
      readonly limit: LimitKind | null;
      readonly finalMessageId: string;
    }
  | {
      readonly kind: "failed";
      readonly text: string;
      readonly error: RunError;
      readonly cause: "provider" | "internal";
      readonly usage: Usage | null;
      /** The assistant message still streaming, or null when none is open. */
      readonly openMessageId: string | null;
    }
  | {
      readonly kind: "cancelled";
      readonly text: string;
      readonly usage: Usage | null;
      readonly openMessageId: string | null;
    };

/** A run ends, or it pauses and a later `resume` continues it. */
export type LoopOutcome = EndedOutcome | AwaitingApprovalOutcome;

/** Everything the loop mutates, in one place, so a step reads and writes no hidden state. */
export interface LoopState {
  /** Tool rounds completed so far: 0 during the first model call. Compared with `maxToolRounds`. */
  round: number;
  /** Tool calls handed to the executor so far. Compared with `maxToolExecutions`. */
  executionsUsed: number;
  /** The last `callOrdinal` assigned. Per run, never reused. */
  ordinal: number;
  /** Provider call ids seen in this run, to answer a repeated id once. */
  readonly seenCallIds: Set<string>;
  /** Sum of the usage the provider reported, or null when it reported none. */
  usage: Usage | null;
  retriesUsed: number;
  /** One per run, shared by every `ToolCallScope`. */
  readonly resultBudget: ResultBudget;
  /** The conversation as the model sees it, growing with each round. */
  readonly messages: Message[];
  /**
   * The assistant message the current model call writes into. Null in the short span after a
   * tool round settled its message and before the next placeholder is opened.
   */
  openMessageId: string | null;
}
