import type { RunStatus } from "@anton/domain";
import type { Assert, MutuallyAssignable } from "./type-assertions.js";

export const RUN_STATUSES = [
  "received",
  "context_building",
  "model_running",
  "tool_policy_check",
  "awaiting_approval",
  "tool_running",
  "continuing_model",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

// Fails to compile when the tuple and the domain union drift apart, in either direction.
export type RunStatusesMatchDomain = Assert<
  MutuallyAssignable<(typeof RUN_STATUSES)[number], RunStatus>
>;
