import type { Clock, JsonValue } from "@anton/domain";
import { ToolOutputError, createToolContext } from "@anton/tool-registry";
import type { ToolImplementation, ToolLogger, ValidatedInput } from "@anton/tool-registry";
import { createBoundLogger } from "./bound-logger.js";
import type { Scheduler } from "./contracts.js";
import { readErrorClass } from "./error-class.js";
import type { SingleUse } from "./single-use.js";

export type ToolOutputErrorReason = ToolOutputError["reason"];

export type LimitedExecutionResult =
  | { readonly kind: "value"; readonly value: JsonValue }
  /** The tool threw. Only the error class name is kept: the message may quote private data. */
  | { readonly kind: "threw"; readonly errorClass: string }
  | { readonly kind: "output_error"; readonly reason: ToolOutputErrorReason }
  | { readonly kind: "timed_out" }
  | { readonly kind: "cancelled" };

export interface RunToolWithLimitsArgs {
  readonly implementation: ToolImplementation;
  /** Single-use so the validated input reaches `execute` exactly once. */
  readonly input: SingleUse<ValidatedInput>;
  readonly runId: string;
  readonly conversationId: string;
  readonly logger: ToolLogger;
  readonly clock: Clock;
  /** From the tool metadata. */
  readonly timeoutMs: number;
  /** The run's signal: an abort ends the call as `cancelled`. */
  readonly signal: AbortSignal;
  readonly scheduler: Scheduler;
  /** Extra IDs added to every log line of the tool and of this module. Optional. */
  readonly logFields?: { readonly executionId?: string; readonly toolId?: string };
}

const OUTPUT_ERROR_REASONS: readonly ToolOutputErrorReason[] = [
  "output_schema_mismatch",
  "output_not_json",
  "output_too_large",
];

interface CallState {
  closed: boolean;
  toolStarted: boolean;
  abandoned: boolean;
  cancelTimer?: () => void;
}

/**
 * Executions the caller stopped waiting for (timeout, cancel) whose promise has not settled.
 * A tool that ignores its signal keeps running in the background, so this is the number to watch.
 * Process-wide on purpose: it measures leaked work, which no single call can see.
 */
let abandonedInFlight = 0;

export function countAbandonedExecutions(): number {
  return abandonedInFlight;
}

/**
 * Runs `execute` with a timeout and an abort signal, and turns every way it can end into a
 * value. Never rejects.
 *
 * The first of three events decides the result: the tool settles, the timer fires, or the run
 * signal aborts. After that the call is over: a timeout or cancel returns AT ONCE and does not
 * wait for a tool that ignores its signal, and whatever the tool does later is dropped.
 */
export function runToolWithLimits(args: RunToolWithLimitsArgs): Promise<LimitedExecutionResult> {
  if (args.signal.aborted) return Promise.resolve({ kind: "cancelled" });
  return new Promise((resolve) => {
    startLimitedExecution(args, resolve);
  });
}

function startLimitedExecution(
  args: RunToolWithLimitsArgs,
  resolve: (result: LimitedExecutionResult) => void,
): void {
  const logger = createBoundLogger(args.logger, { runId: args.runId, ...args.logFields });
  const toolAbort = new AbortController();
  // One object, so the latch state is read fresh in every callback.
  const call: CallState = { closed: false, toolStarted: false, abandoned: false };

  const onRunAborted = (): void => {
    close({ kind: "cancelled" }, true);
  };

  /** The one-shot latch: only the first caller settles the call. */
  function close(result: LimitedExecutionResult, abandonTool: boolean): void {
    if (call.closed) return;
    call.closed = true;
    // Only a tool that is actually running can be left behind.
    call.abandoned = abandonTool && call.toolStarted;
    if (call.abandoned) abandonedInFlight += 1;
    call.cancelTimer?.();
    args.signal.removeEventListener("abort", onRunAborted);
    resolve(result);
    // After the latch, so a tool that reacts to the abort cannot beat the result.
    if (result.kind === "timed_out") toolAbort.abort();
  }

  function dropLateSettle(outcome: "value" | "error", errorClass?: string): void {
    if (!call.abandoned) return;
    abandonedInFlight -= 1;
    safeLog(() => {
      logger.warn(
        {
          lateOutcome: outcome,
          ...(errorClass === undefined ? {} : { errorClass }),
          abandonedInFlight,
        },
        "Abandoned tool execution finished after its call ended",
      );
    });
  }

  args.signal.addEventListener("abort", onRunAborted, { once: true });
  call.cancelTimer = args.scheduler(() => {
    close({ kind: "timed_out" }, true);
  }, args.timeoutMs);
  // A scheduler may fire inside its own call, before `cancelTimer` was stored.
  if (call.closed) {
    call.cancelTimer();
    return;
  }

  const context = createToolContext({
    runId: args.runId,
    conversationId: args.conversationId,
    signal: AbortSignal.any([args.signal, toolAbort.signal]),
    logger,
    clock: args.clock,
  });

  call.toolStarted = true;
  // `new Promise` turns a synchronous throw in `execute` into a rejection.
  const toolPromise = new Promise<JsonValue>((settle) => {
    settle(args.implementation.execute(args.input.take(), context));
  });
  // Attached at once, so a rejection after the latch closed is never unhandled.
  toolPromise.then(
    (value) => {
      if (call.closed) {
        dropLateSettle("value");
        return;
      }
      close(mapValue(value), false);
    },
    (error: unknown) => {
      const mapped = mapError(error);
      if (call.closed) {
        dropLateSettle("error", mapped.kind === "threw" ? mapped.errorClass : mapped.kind);
        return;
      }
      close(mapped, false);
    },
  );
}

function mapValue(value: JsonValue | undefined): LimitedExecutionResult {
  // A hand-built implementation may resolve to nothing. `defineTool` never does.
  if (value === undefined) return { kind: "output_error", reason: "output_not_json" };
  return { kind: "value", value };
}

function mapError(error: unknown): LimitedExecutionResult {
  try {
    if (error instanceof ToolOutputError && OUTPUT_ERROR_REASONS.includes(error.reason)) {
      return { kind: "output_error", reason: error.reason };
    }
  } catch {
    // A hostile object can throw from `instanceof` or a getter: treat it as a plain throw.
  }
  return { kind: "threw", errorClass: readErrorClass(error) };
}

/** A failing logger must not turn a dropped late result into an unhandled rejection. */
function safeLog(write: () => void): void {
  try {
    write();
  } catch {
    // Diagnostics only: the call already ended, and there is nothing left to protect.
  }
}
