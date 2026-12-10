import { assertRunTransition, toolResultMessage } from "@anton/domain";
import type {
  Clock,
  RunStatus,
  RunTransitionReason,
  ToolCall,
  ToolExecutionOutcome,
  ToolRejectionReason,
  ToolResultMessage,
} from "@anton/domain";
import type {
  LoopEvents,
  ModelTurn,
  ModelTurnResult,
  RunStatePort,
  ToolCompletedPayload,
  ApprovalRequiredPayload,
  ToolRequestedPayload,
  ToolResultMeta,
  ToolRoundMeta,
  ToolStartedPayload,
  TranscriptPort,
} from "../loop/ports.js";
import type {
  ToolCallScope,
  ToolExecutionResult,
  ToolExecutor,
} from "../tool-execution/contracts.js";

// In-memory fakes of the loop ports, for the loop tests and for the server's integration tests.
// They import no test runner. Each fake can write to one shared journal, so a test can assert the
// order across ports (persisted rows, run states and events).

/** One line per observable step, in the order they happened across all ports. */
export type Journal = string[];

export function createJournal(): Journal {
  return [];
}

export type ScriptStep<TArgs extends unknown[], TResult> =
  TResult | ((...args: TArgs) => TResult | Promise<TResult>);

async function resolveStep<TArgs extends unknown[], TResult>(
  step: ScriptStep<TArgs, TResult>,
  args: TArgs,
): Promise<TResult> {
  return typeof step === "function"
    ? await (step as (...stepArgs: TArgs) => TResult | Promise<TResult>)(...args)
    : step;
}

export interface ManualClock extends Clock {
  advance(ms: number): void;
}

export const CLOCK_START_MS = Date.parse("2026-12-03T10:00:00.000Z");

export function createManualClock(startMs: number = CLOCK_START_MS): ManualClock {
  let currentMs = startMs;
  return {
    now: () => new Date(currentMs),
    advance: (ms) => {
      currentMs += ms;
    },
  };
}

// ---------------------------------------------------------------------------------- transcript

export type TranscriptEntry =
  | {
      readonly kind: "round";
      readonly messageId: string;
      readonly text: string;
      readonly toolCalls: readonly ToolCall[];
      readonly meta: ToolRoundMeta;
    }
  | { readonly kind: "result"; readonly message: ToolResultMessage; readonly meta: ToolResultMeta }
  | { readonly kind: "open"; readonly messageId: string };

export interface InMemoryTranscript extends TranscriptPort {
  readonly entries: readonly TranscriptEntry[];
  /** Makes the next write of this kind throw, as a failing repository would. */
  failOn(kind: TranscriptEntry["kind"]): void;
}

export function createInMemoryTranscript(journal: Journal = []): InMemoryTranscript {
  const entries: TranscriptEntry[] = [];
  const failing = new Set<TranscriptEntry["kind"]>();
  let opened = 0;

  const guard = (kind: TranscriptEntry["kind"]): void => {
    if (failing.has(kind)) throw new Error(`transcript ${kind} failed`);
  };

  return {
    entries,
    failOn: (kind) => {
      failing.add(kind);
    },
    openAssistantMessage() {
      guard("open");
      opened += 1;
      const messageId = `msg_open_${String(opened)}`;
      entries.push({ kind: "open", messageId });
      journal.push(`transcript.open ${messageId}`);
      return messageId;
    },
    completeToolRound(messageId, text, toolCalls, meta) {
      guard("round");
      entries.push({ kind: "round", messageId, text, toolCalls, meta });
      journal.push(`transcript.round ${messageId} calls=${String(toolCalls.length)}`);
    },
    appendToolResult(message, meta) {
      guard("result");
      entries.push({ kind: "result", message, meta });
      journal.push(`transcript.result ${message.toolCallId} ordinal=${String(meta.callOrdinal)}`);
    },
  };
}

// ------------------------------------------------------------------------------------ run state

export interface RecordedTransition {
  readonly from: RunStatus;
  readonly to: RunStatus;
  readonly reason: RunTransitionReason;
}

export interface RecordingRunState extends RunStatePort {
  readonly transitions: readonly RecordedTransition[];
  readonly status: RunStatus;
}

/** Applies the real ADR-0020 edges: an illegal move throws, as the server's port does. */
export function createRecordingRunState(
  initial: RunStatus = "model_running",
  journal: Journal = [],
): RecordingRunState {
  const transitions: RecordedTransition[] = [];
  let status = initial;
  return {
    transitions,
    get status() {
      return status;
    },
    advance(next, reason) {
      assertRunTransition(status, next);
      transitions.push({ from: status, to: next, reason });
      status = next;
      journal.push(`state ${next}`);
    },
  };
}

// --------------------------------------------------------------------------------------- events

export type RecordedLoopEvent =
  | { readonly type: "assistantMessage"; readonly messageId: string; readonly text: string }
  | ({ readonly type: "toolRequested" } & ToolRequestedPayload)
  | ({ readonly type: "toolStarted" } & ToolStartedPayload)
  | ({ readonly type: "toolCompleted" } & ToolCompletedPayload)
  | ({ readonly type: "approvalRequired" } & ApprovalRequiredPayload);

export interface RecordingLoopEvents extends LoopEvents {
  readonly events: readonly RecordedLoopEvent[];
}

export function createRecordingLoopEvents(journal: Journal = []): RecordingLoopEvents {
  const events: RecordedLoopEvent[] = [];
  return {
    events,
    assistantMessage(messageId, text) {
      events.push({ type: "assistantMessage", messageId, text });
      journal.push(`event.assistantMessage ${messageId}`);
    },
    toolRequested(payload) {
      events.push({ type: "toolRequested", ...payload });
      journal.push(`event.toolRequested ${String(payload.callOrdinal)}`);
    },
    toolStarted(payload) {
      events.push({ type: "toolStarted", ...payload });
      journal.push(`event.toolStarted ${String(payload.callOrdinal)}`);
    },
    toolCompleted(payload) {
      events.push({ type: "toolCompleted", ...payload });
      journal.push(`event.toolCompleted ${String(payload.callOrdinal)}`);
    },
    approvalRequired(payload) {
      events.push({ type: "approvalRequired", ...payload });
      journal.push(`event.approvalRequired ${String(payload.callOrdinal)}`);
    },
  };
}

// ---------------------------------------------------------------------------------- model turn

export type ModelTurnStep = ScriptStep<[Parameters<ModelTurn["run"]>[0]], ModelTurnResult>;

export interface ScriptedModelTurn extends ModelTurn {
  readonly calls: readonly Parameters<ModelTurn["run"]>[0][];
}

/** Plays `steps` in order, one per `run`. A step may be a function to act during the call. */
export function createScriptedModelTurn(
  steps: readonly ModelTurnStep[] | (() => ModelTurnStep),
  journal: Journal = [],
): ScriptedModelTurn {
  const calls: Parameters<ModelTurn["run"]>[0][] = [];
  return {
    calls,
    async run(args) {
      calls.push(args);
      journal.push(`turn.run ${args.messageId}`);
      const step = typeof steps === "function" ? steps() : steps[calls.length - 1];
      if (step === undefined) throw new Error("The scripted model turn has no step left.");
      return resolveStep(step, [args]);
    },
  };
}

// ------------------------------------------------------------------------------- tool executor

export type ToolExecutorStep = ScriptStep<[ToolCall, ToolCallScope], ToolExecutionResult>;

export interface ScriptedToolExecutor extends ToolExecutor {
  readonly calls: readonly { readonly call: ToolCall; readonly scope: ToolCallScope }[];
}

/** Plays `steps` in order; with no step left it answers every call with a success. */
export function createScriptedToolExecutor(
  steps: readonly ToolExecutorStep[] | (() => ToolExecutorStep) = [],
  journal: Journal = [],
): ScriptedToolExecutor {
  const calls: { call: ToolCall; scope: ToolCallScope }[] = [];
  return {
    calls,
    async execute(call, scope) {
      calls.push({ call, scope });
      journal.push(`executor.execute ${call.id}`);
      const step = typeof steps === "function" ? steps() : steps[calls.length - 1];
      return resolveStep(step ?? succeededResult(call), [call, scope]);
    },
    // The scripted executor never pauses: a pausing test supplies its own executor.
    executeOrPause(call, scope) {
      return this.execute(call, scope);
    },
  };
}

export function succeededResult(call: ToolCall, resultText = "ok"): ToolExecutionResult {
  return {
    executionId: `exec_${call.id}`,
    outcome: { status: "succeeded", resultChars: resultText.length, truncated: false },
    message: toolResultMessage(call.id, resultText, false),
  };
}

export function rejectedResult(call: ToolCall, reason: ToolRejectionReason): ToolExecutionResult {
  return {
    executionId: `exec_${call.id}`,
    outcome: { status: "rejected", reason },
    message: toolResultMessage(call.id, `rejected: ${reason}`, true),
  };
}

export function resultWithOutcome(
  call: ToolCall,
  outcome: ToolExecutionOutcome,
): ToolExecutionResult {
  return {
    executionId: `exec_${call.id}`,
    outcome,
    message: toolResultMessage(call.id, outcome.status, outcome.status !== "succeeded"),
  };
}
