import type { ModelFacingTool } from "@anton/tool-registry";
import { createCatalogSelector } from "./catalog-selector.js";
import { assertValidLimits } from "./limits.js";
import { buildRequest, callModel, usageOf } from "./model-call.js";
import {
  cancelledOutcome,
  completedOutcome,
  internalFailureOutcome,
  limitOutcome,
  providerFailureOutcome,
} from "./outcomes.js";
import type { AgentLoopDeps } from "./ports.js";
import { createRunContext, wallClockExceeded } from "./run-context.js";
import type { RunContext } from "./run-context.js";
import { runToolRound } from "./tool-round.js";
import type { AgentRunInput, LoopOutcome } from "./types.js";
import { addUsage } from "./usage.js";

/**
 * The bounded model/tool loop (spec 6.2). Plain function with an explicit `LoopState`.
 * Never throws for a model or tool problem: every end is a `LoopOutcome`. It throws only for
 * invalid `limits`, before anything runs.
 *
 * It never writes a terminal run state: the caller settles the outcome (completed, failed,
 * cancelled). It moves the run through the tool states only.
 */
export type RunAgent = (input: AgentRunInput, deps: AgentLoopDeps) => Promise<LoopOutcome>;

export const runAgent: RunAgent = async (input, deps) => {
  assertValidLimits(deps.limits);
  const run = createRunContext(input, deps);
  try {
    return await driveLoop(run);
  } catch (error) {
    // A port (repository, run state) or a bug: the model is never blamed for it.
    return internalFailureOutcome(run, error);
  } finally {
    // Every end frees the per-run discovery state, a throw included.
    deps.toolSelector?.endRun(input.runId);
  }
};

/**
 * Terminates: every pass either returns or completes a tool round, and a tool round beyond
 * `maxToolRounds` is refused before anything is persisted.
 */
async function driveLoop(run: RunContext): Promise<LoopOutcome> {
  const { deps, input, state } = run;
  const selector = deps.toolSelector ?? createCatalogSelector(deps.catalog);
  for (;;) {
    if (input.signal.aborted) return cancelledOutcome(run);
    if (wallClockExceeded(run)) return limitOutcome(run, "max_wall_clock", "");

    const offered = selector.select({
      runId: input.runId,
      userText: input.userText,
      grantedPermissions: deps.grantedPermissions,
    });
    logOffered(run, offered);
    const request = buildRequest(state.messages, offered, deps.redactor);
    const result = await callModel(run, request, (attempt) => {
      state.usage = addUsage(state.usage, usageOf(attempt));
    });

    switch (result.kind) {
      case "answer":
        return completedOutcome(run, result);
      case "failed":
        return providerFailureOutcome(run, result);
      case "cancelled":
        return cancelledOutcome(run, result.text);
      case "tool_calls": {
        const offeredToolIds = new Set(offered.map((tool) => tool.name));
        const stop = await runToolRound(run, { ...result, offeredToolIds });
        if (stop !== null) return stop;
      }
    }
  }
}

/** Ids only: never the user text or a description. */
function logOffered(run: RunContext, offered: readonly ModelFacingTool[]): void {
  if (offered.length === 0) return;
  run.deps.logger.debug(
    {
      runId: run.input.runId,
      round: run.state.round + 1,
      offeredCount: offered.length,
      offeredToolIds: offered.map((tool) => tool.name),
    },
    "Tools offered to the model.",
  );
}
