import type { Message, Usage } from "@anton/domain";
import type { ModelRequest } from "@anton/model-providers";
import type { ModelFacingTool } from "@anton/tool-registry";
import { RETRY_DELAY_MS } from "./limits.js";
import type { ModelTurnResult } from "./ports.js";
import { requireOpenMessage } from "./run-context.js";
import type { RunContext } from "./run-context.js";

/**
 * With no tools the request has no `tools` key at all, so it is the same request the single-shot
 * P2 flow sent. The message list is copied: the loop keeps appending to its own.
 */
export function buildRequest(
  messages: readonly Message[],
  offered: readonly ModelFacingTool[],
): ModelRequest {
  if (offered.length === 0) return { messages: [...messages] };
  return {
    messages: [...messages],
    tools: offered.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    })),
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
    deps.logger.info(
      { runId: input.runId, retriesUsed: state.retriesUsed },
      "Retrying model call.",
    );
    if (!(await waitBeforeRetry(run))) return { kind: "cancelled", text: "" };
  }
}
