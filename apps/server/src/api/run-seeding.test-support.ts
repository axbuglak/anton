import { safeRunError } from "@anton/shared";
import type { ChatRepositories, Run, RunStatus, RunTransitionReason, Usage } from "@anton/domain";
import { createIdGenerator } from "../ids/create-id-generator.js";

// Test-only: puts a run into a chosen status through the repository interface, using only legal
// transitions. The build excludes it (tsconfig.build.json).

export const SEEDED_PROVIDER_ID = "provider-id-marker-4c2b";
export const SEEDED_MODEL_ID = "model-id-marker-8d1e";
export const SEEDED_USAGE: Usage = { inputTokens: 12, outputTokens: 34, costUsd: 0.5 };

type RunRepositoryPort = ChatRepositories["runs"];

// Every status is reached by its shortest legal path from `received`.
const PATH_TO: Record<RunStatus, readonly RunStatus[]> = {
  received: [],
  context_building: ["context_building"],
  model_running: ["context_building", "model_running"],
  tool_policy_check: ["context_building", "model_running", "tool_policy_check"],
  awaiting_approval: [
    "context_building",
    "model_running",
    "tool_policy_check",
    "awaiting_approval",
  ],
  tool_running: ["context_building", "model_running", "tool_policy_check", "tool_running"],
  continuing_model: [
    "context_building",
    "model_running",
    "tool_policy_check",
    "tool_running",
    "continuing_model",
  ],
  completed: ["context_building", "model_running", "completed"],
  failed: ["context_building", "model_running", "failed"],
  cancelled: ["cancelled"],
  interrupted: ["context_building", "model_running", "interrupted"],
};

const REASON_FOR: Partial<Record<RunStatus, RunTransitionReason>> = {
  context_building: "input_stored",
  model_running: "request_sent",
  completed: "answer_complete",
  failed: "provider_error",
  cancelled: "user_cancel",
  interrupted: "server_restart",
};
const DEFAULT_REASON: RunTransitionReason = "request_sent";

/** Every transient status. Startup reconciliation interrupts all of them except `awaiting_approval`. */
export const TRANSIENT_STATUSES_TO_SEED = [
  "received",
  "context_building",
  "model_running",
  "tool_policy_check",
  "awaiting_approval",
  "tool_running",
  "continuing_model",
] as const satisfies readonly RunStatus[];

/** The statuses a restart interrupts: a run waiting for a person survives it (ADR-0039). */
export const EXECUTING_STATUSES_TO_SEED = TRANSIENT_STATUSES_TO_SEED.filter(
  (status) => status !== "awaiting_approval",
);

/** Creates a run for `conversationId` and walks it to `status`. */
export function seedRun(runs: RunRepositoryPort, conversationId: string, status: RunStatus): Run {
  const created = runs.create({
    id: createIdGenerator().next("run"),
    conversationId,
    providerId: SEEDED_PROVIDER_ID,
    modelId: SEEDED_MODEL_ID,
  });
  let current = created.status;
  for (const next of PATH_TO[status]) {
    const result = runs.transition(created.id, {
      expected: current,
      next,
      reason: REASON_FOR[next] ?? DEFAULT_REASON,
      ...(next === "failed" ? { error: safeRunError("unavailable", true) } : {}),
      ...(next === "completed" ? { finishReason: "length", usage: SEEDED_USAGE } : {}),
    });
    if (result.outcome !== "updated") {
      throw new Error("The seeded run changed under the test.");
    }
    current = next;
  }
  const seeded = runs.get(created.id);
  if (seeded === null) {
    throw new Error("The seeded run vanished.");
  }
  return seeded;
}
