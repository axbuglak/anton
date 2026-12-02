import { MalformedResponseError } from "../../contracts/index.js";
import type { FinishReason } from "../../contracts/index.js";

// A Map, not an object: a reason such as "constructor" must not resolve through the prototype.
const FINISH_REASONS: ReadonlyMap<string, FinishReason> = new Map([
  ["stop", "stop"],
  ["length", "length"],
  ["tool_calls", "tool_calls"],
]);

/** Any other value is an error rather than a guess (ADR-0007). The message never echoes it. */
export function mapFinishReason(wire: string | null | undefined): FinishReason {
  const reason = FINISH_REASONS.get(wire ?? "");
  if (reason === undefined) {
    throw new MalformedResponseError("Gateway response has an unsupported finish reason");
  }
  return reason;
}
