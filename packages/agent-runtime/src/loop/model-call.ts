import type { Message, Usage } from "@anton/domain";
import type { ModelRequest, ToolDefinition } from "@anton/model-providers";
import type { ModelFacingTool } from "@anton/tool-registry";
import { redactMessages } from "../context/redaction.js";
import type { Redactor } from "../context/types.js";
import { RETRY_DELAY_MS } from "./limits.js";
import type { ModelTurnResult } from "./ports.js";
import { requireOpenMessage } from "./run-context.js";
import type { RunContext } from "./run-context.js";

/**
 * The provider's view of the tools the catalog offers. The loop uses it every round, and the
 * server uses it to price the same tools when it builds the first request (P3-05), so the two
 * cannot drift.
 */
export function toToolDefinitions(offered: readonly ModelFacingTool[]): ToolDefinition[] {
  return offered.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/**
 * The one place a provider request is made, so the one place secrets are masked: every round
 * sends a redacted copy of the transcript, while the loop's own messages (and so the stored rows
 * and events) stay as they were. A throwing redactor propagates: the run fails, raw text is
 * never sent.
 *
 * With no tools the request has no `tools` key at all, so it is the same request the single-shot
 * P2 flow sent.
 */
export function buildRequest(
  messages: readonly Message[],
  offered: readonly ModelFacingTool[],
  redactor: Redactor,
): ModelRequest {
  const outgoing = redactMessages(messages, redactor);
  if (offered.length === 0) return { messages: outgoing };
  return {
    messages: outgoing,
    tools: toToolDefinitions(offered),
  };
}

export function usageOf(result: ModelTurnResult): Usage | null {
  return result.kind === "cancelled" ? null : result.usage;
}

/** Only a failure the provider calls transient, before any text reached the client. */
function isRetryable(run: RunContext, result: ModelTurnResult): boolean {
  return (
    result.kind === "failed" &&
    result.error.retryable &&
    !result.producedOutput &&
    run.state.retriesUsed < run.deps.limits.maxTransientRetries
  );
}

/** Resolves true after the retry delay, or false at once when the run is cancelled meanwhile. */
function waitBeforeRetry(run: RunContext): Promise<boolean> {
  const { signal } = run.input;
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let finished = false;
    let cancelTimer: () => void = () => undefined;
    const finish = (proceed: boolean): void => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", onAbort);
      resolve(proceed);
    };
    function onAbort(): void {
      cancelTimer();
      finish(false);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    cancelTimer = run.deps.schedule(() => {
      finish(true);
    }, RETRY_DELAY_MS);
  });
}

/**
 * One model call with the bounded transient retry. A retry re-sends the same request into the
 * same placeholder. `onAttempt` sees every result, so billed usage of a failed try is counted.
 */
export async function callModel(
  run: RunContext,
  request: ModelRequest,
  onAttempt: (result: ModelTurnResult) => void,
): Promise<ModelTurnResult> {
  const { deps, input, state } = run;
  for (;;) {
    const result = await deps.turn.run({
      request,
      signal: input.signal,
      messageId: requireOpenMessage(state),
    });
    onAttempt(result);
    if (!isRetryable(run, result)) return result;
    state.retriesUsed += 1;
    if (result.kind === "failed") {
      deps.audit?.recordTelemetry({
        type: "error.recorded",
        actor: "system",
        resourceType: "run",
        resourceId: input.runId,
        runId: input.runId,
        metadata: { code: result.error.code, retryable: true, attempt: state.retriesUsed },
      });
    }
    deps.logger.info(
      { runId: input.runId, retriesUsed: state.retriesUsed },
      "Retrying model call.",
    );
    if (!(await waitBeforeRetry(run))) return { kind: "cancelled", text: "" };
  }
}
