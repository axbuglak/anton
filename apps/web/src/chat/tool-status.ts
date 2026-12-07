import type { ToolActivityStatus } from "./chat-types.js";

/**
 * One mapping for the live events and the saved rows: only a success is "done", a refusal is
 * "rejected", and everything else (error, timeout, cancel, interruption) reads as "failed".
 */
export function toolStatusOf(outcome: string): ToolActivityStatus {
  if (outcome === "succeeded") return "done";
  if (outcome === "rejected") return "rejected";
  return "failed";
}
