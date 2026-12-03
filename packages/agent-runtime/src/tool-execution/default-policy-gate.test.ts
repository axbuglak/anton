import { describe, expect, it } from "vitest";
import { createDefaultPolicyGate } from "./default-policy-gate.js";
import { defineEchoTool } from "./testing/executor-harness.js";

describe("createDefaultPolicyGate", () => {
  const gate = createDefaultPolicyGate();
  const queryFor = (risk: "low" | "medium" | "high") => ({
    tool: defineEchoTool({ risk }).metadata,
    input: { text: "x" },
    argumentsHash: "hash",
    runId: "run_1",
    conversationId: "conv_1",
  });

  it.each([
    { risk: "low" as const, expected: { decision: "allow" } },
    { risk: "medium" as const, expected: { decision: "deny", reason: "risk_not_allowed" } },
    { risk: "high" as const, expected: { decision: "deny", reason: "risk_not_allowed" } },
  ])("decides $risk risk", async ({ risk, expected }) => {
    expect(await gate.evaluate(queryFor(risk))).toEqual(expected);
  });
});
