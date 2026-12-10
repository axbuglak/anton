import { isAllowedRunTransition } from "@anton/domain";
import type { Permission, RunStatus, ToolCall, Usage } from "@anton/domain";
import type { ModelFacingTool, ToolCatalog } from "@anton/tool-registry";
import type { Redactor } from "../context/types.js";
import { DEFAULT_AGENT_LIMITS } from "../loop/limits.js";
import type { AgentLimits } from "../loop/limits.js";
import type { AgentLoopDeps, ModelTurnResult } from "../loop/ports.js";
import { runAgent } from "../loop/run-agent.js";
import type { AgentRunInput, LoopOutcome } from "../loop/types.js";
import { createRecordingLogger } from "../tool-execution/testing/executor-harness.js";
import type { RecordingLogger } from "../tool-execution/testing/executor-harness.js";
import {
  CLOCK_START_MS,
  createInMemoryTranscript,
  createJournal,
  createManualClock,
  createRecordingLoopEvents,
  createRecordingRunState,
  createScriptedModelTurn,
  createScriptedToolExecutor,
} from "./in-memory-ports.js";
import type {
  InMemoryTranscript,
  Journal,
  ManualClock,
  ModelTurnStep,
  RecordingLoopEvents,
  RecordingRunState,
  ScriptedModelTurn,
  ScriptedToolExecutor,
  ToolExecutorStep,
} from "./in-memory-ports.js";
import { createManualScheduler } from "./manual-scheduler.js";
import type { ManualScheduler } from "./manual-scheduler.js";

export const INITIAL_MESSAGE_ID = "msg_initial";

/** Tests that do not exercise redaction send text unchanged. */
export const identityRedactor: Redactor = (text) => text;

/** A catalog of enabled tools with the given IDs, for tests that script the executor. */
export function createFakeCatalog(
  toolIds: readonly string[],
  /** Registered, but not offered to the model (disabled, or missing a permission). */
  unofferedToolIds: readonly string[] = [],
): Pick<ToolCatalog, "get" | "listForModel"> {
  const tools: ModelFacingTool[] = [...toolIds].sort().map((id) => ({
    name: id,
    description: `Test tool ${id}.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }));
  return {
    get: (id) =>
      toolIds.includes(id) || unofferedToolIds.includes(id)
        ? {
            id,
            description: `Test tool ${id}.`,
            inputSchema: { type: "object" },
            risk: "low",
            permissions: [],
            timeoutMs: 1000,
            enabled: true,
            source: "native",
          }
        : undefined,
    listForModel: () => tools,
  } as Pick<ToolCatalog, "get" | "listForModel">;
}

export interface LoopHarnessOptions {
  readonly turns: readonly ModelTurnStep[] | (() => ModelTurnStep);
  readonly executorSteps?: readonly ToolExecutorStep[] | (() => ToolExecutorStep);
  readonly toolIds?: readonly string[];
  /** Tools the catalog knows but does not offer to the model. */
  readonly unofferedToolIds?: readonly string[];
  readonly limits?: Partial<AgentLimits>;
  readonly signal?: AbortSignal;
  readonly deps?: Partial<AgentLoopDeps>;
  readonly input?: Partial<AgentRunInput>;
  readonly grantedPermissions?: ReadonlySet<Permission>;
  /** The stored run status the loop starts from. `tool_running` for a resumed run (ADR-0039). */
  readonly initialRunStatus?: RunStatus;
}

export interface LoopHarness {
  readonly journal: Journal;
  readonly transcript: InMemoryTranscript;
  readonly runState: RecordingRunState;
  readonly events: RecordingLoopEvents;
  readonly turn: ScriptedModelTurn;
  readonly executor: ScriptedToolExecutor;
  readonly clock: ManualClock;
  readonly scheduler: ManualScheduler;
  readonly logger: RecordingLogger;
  readonly deps: AgentLoopDeps;
  readonly input: AgentRunInput;
  run(): Promise<LoopOutcome>;
}

export function createLoopHarness(options: LoopHarnessOptions): LoopHarness {
  const journal = createJournal();
  const transcript = createInMemoryTranscript(journal);
  const runState = createRecordingRunState(options.initialRunStatus ?? "model_running", journal);
  const events = createRecordingLoopEvents(journal);
  const turn = createScriptedModelTurn(options.turns, journal);
  const executor = createScriptedToolExecutor(options.executorSteps ?? [], journal);
  const clock = createManualClock();
  const scheduler = createManualScheduler();
  const logger = createRecordingLogger();
  const deps: AgentLoopDeps = {
    turn,
    catalog: createFakeCatalog(options.toolIds ?? ["test.echo"], options.unofferedToolIds),
    executor,
    transcript,
    runState,
    events,
    clock,
    schedule: scheduler.schedule,
    limits: { ...DEFAULT_AGENT_LIMITS, ...options.limits },
    grantedPermissions: options.grantedPermissions ?? new Set<Permission>(),
    logger,
    redactor: identityRedactor,
    ...options.deps,
  };
  const input: AgentRunInput = {
    runId: "run_test",
    conversationId: "conv_test",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    userText: "hello",
    signal: options.signal ?? new AbortController().signal,
    startedAtMs: CLOCK_START_MS,
    initialMessageId: INITIAL_MESSAGE_ID,
    ...options.input,
  };
  return {
    journal,
    transcript,
    runState,
    events,
    turn,
    executor,
    clock,
    scheduler,
    logger,
    deps,
    input,
    run: () => runAgent(input, deps),
  };
}

export function answerTurn(text = "done", usage: Usage | null = null): ModelTurnResult {
  return { kind: "answer", text, finishReason: "stop", usage };
}

export function toolCallsTurn(
  calls: readonly ToolCall[],
  text = "",
  usage: Usage | null = null,
): ModelTurnResult {
  return { kind: "tool_calls", text, toolCalls: calls, usage };
}

export function call(id: string, name = "test.echo"): ToolCall {
  return { id, name, arguments: { text: "hi" } };
}

/** The recorded run-state moves form a legal chain that starts at `model_running`. */
export function transitionTargets(harness: LoopHarness): RunStatus[] {
  return harness.runState.transitions.map((transition) => transition.to);
}

/** True when the server can settle `outcome` from where the loop left the run state. */
export function isSettleable(harness: LoopHarness, outcome: LoopOutcome): boolean {
  return isAllowedRunTransition(harness.runState.status, outcome.kind);
}
