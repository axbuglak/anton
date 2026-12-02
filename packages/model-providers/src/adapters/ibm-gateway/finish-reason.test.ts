import { describe, expect, it } from "vitest";
import { MalformedResponseError } from "../../contracts/index.js";
import { mapFinishReason } from "./finish-reason.js";

describe("mapFinishReason", () => {
  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["tool_calls", "tool_calls"],
  ] as const)("maps %s to %s", (wire, canonical) => {
    expect(mapFinishReason(wire)).toBe(canonical);
  });

  it.each([
    "content_filter",
    "function_call",
    "STOP",
    "",
    " stop",
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    null,
    undefined,
  ])("rejects %j without echoing it", (wire) => {
    const failure = captureFailure(() => mapFinishReason(wire));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expect(failure.message).toBe("Gateway response has an unsupported finish reason");
  });
});

function captureFailure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the action to throw");
}
