import type { Permission } from "@anton/domain";
import type { ModelFacingTool } from "@anton/tool-registry";
import type { ToolSelector } from "../discovery/types.js";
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
import { resumeToolRound, runToolRound } from "./tool-round.js";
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
  const offerable = deps.offerablePermissions ?? deps.grantedPermissions;
  if (input.resume !== undefined) {
    // Same loop, entered mid-round: first finish the round the run paused in (ADR-0039).
    const stop = await resumeToolRound(run, resumeOfferedToolIds(run, selector, offerable));
    if (stop !== null) return stop;
  }
  for (;;) {
    if (input.signal.aborted) return cancelledOutcome(run);
    if (wallClockExceeded(run)) return limitOutcome(run, "max_wall_clock", "");

    const offered = selector.select({
      runId: input.runId,
      userText: input.userText,
      grantedPermissions: offerable,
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

/**
 * The tools a resumed round may name: what the selector offers now, plus the tool of the paused
 * call itself (it was offered when the model asked, and the pipeline still checks that it is
 * enabled and permitted). Discovery state does not survive a restart, so without this a
 * tool found through `search_tools` before the pause would be `unknown_tool` after it.
 */
function resumeOfferedToolIds(
  run: RunContext,
  selector: ToolSelector,
  offerable: ReadonlySet<Permission>,
): ReadonlySet<string> {
  const { deps, input } = run;
  const ids = new Set(
    selector
      .select({ runId: input.runId, userText: input.userText, grantedPermissions: offerable })
      .map((tool) => tool.name),
  );
  // Only the call the approval was for: it was offered when the model asked, and it passed policy.
  // Sibling calls of the round keep the rule of a normal run (an unoffered tool is unknown_tool).
  const paused = input.resume?.pendingCalls[0];
  if (paused !== undefined && deps.catalog.get(paused.name) !== undefined) ids.add(paused.name);
  return ids;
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
