import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY_CONFIG, parsePolicyConfig } from "./policy-config.js";
import type { PolicyConfig } from "./policy-config.js";
import { createPolicyEngine, riskOfArgument } from "./policy-engine.js";
import type { ArgumentRiskRule } from "./policy-engine.js";

// Argument-aware risk (ADR-0058): the tool's own risk is the floor, the argument can only raise it,
// and nothing in the user's policy file can lower what it raised.

const RULE: ArgumentRiskRule = {
  toolId: "home.act",
  argument: "entityId",
  risks: { light: "medium", lock: "high" },
  fallback: "high",
};
const TOOL = {
  id: "home.act",
  risk: "medium" as const,
  permissions: ["homeassistant.control" as const],
  enabled: true,
};

function decide(entityId: unknown, config: PolicyConfig = DEFAULT_POLICY_CONFIG) {
  return createPolicyEngine({ config, argumentRisks: [RULE] }).evaluate({
    tool: TOOL,
    input: { entityId },
  });
}

function file(partial: Record<string, unknown>): PolicyConfig {
  return parsePolicyConfig(JSON.stringify({ version: 1, ...partial }));
}

describe("riskOfArgument", () => {
  it("reads the part before the first dot from the closed table", () => {
    expect(riskOfArgument(RULE, "light.kitchen")).toBe("medium");
    expect(riskOfArgument(RULE, "lock.front")).toBe("high");
  });

  it.each([
    ["an unknown domain", "vacuum.robot"],
    ["no dot", "light"],
    ["a leading dot", ".light"],
    ["an inherited member name", "constructor.x"],
    ["a prototype key", "__proto__.x"],
    ["a number", 5],
    ["null", null],
    ["undefined", undefined],
  ])("gives the fallback for %s", (_name, value) => {
    expect(riskOfArgument(RULE, value)).toBe("high");
  });
});

describe("argument-aware policy", () => {
  it("a light needs approval and a lock is blocked until high risk is enabled, then needs approval", () => {
    expect(decide("light.kitchen")).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
    expect(decide("lock.front")).toEqual({ decision: "deny", reason: "high_risk_blocked" });
    expect(decide("lock.front", file({ highRiskEnabled: true }))).toEqual({
      decision: "require_approval",
      reason: "high_risk_needs_approval",
    });
  });

  it("an unknown domain, a hostile value and a missing argument are all high", () => {
    for (const value of ["vacuum.robot", "constructor.x", 7, undefined]) {
      expect(decide(value).reason, String(value)).toBe("high_risk_blocked");
    }
  });

  it("a policy file cannot lower a high rule: allow overrides and a medium default do not apply", () => {
    const loosened = file({
      highRiskEnabled: true,
      mediumRisk: "allow",
      tools: { "home.act": "allow" },
    });
    expect(decide("lock.front", loosened)).toEqual({
      decision: "require_approval",
      reason: "high_risk_needs_approval",
    });
    // Without highRiskEnabled it stays blocked, whatever the override says.
    expect(decide("lock.front", file({ tools: { "home.act": "allow" } }))).toEqual({
      decision: "deny",
      reason: "high_risk_blocked",
    });
  });

  it("a user-written override can still tighten a medium call", () => {
    expect(decide("light.kitchen", file({ tools: { "home.act": "deny" } }))).toEqual({
      decision: "deny",
      reason: "override_denied",
    });
  });

  it("never lowers the tool's own risk: a high tool stays high for a low-risk argument", () => {
    const engine = createPolicyEngine({
      config: DEFAULT_POLICY_CONFIG,
      argumentRisks: [{ ...RULE, risks: { light: "low" } }],
    });
    expect(
      engine.evaluate({ tool: { ...TOOL, risk: "high" }, input: { entityId: "light.k" } }),
    ).toEqual({ decision: "deny", reason: "high_risk_blocked" });
  });

  it("does not touch another tool", () => {
    const engine = createPolicyEngine({ config: DEFAULT_POLICY_CONFIG, argumentRisks: [RULE] });
    expect(
      engine.evaluate({ tool: { ...TOOL, id: "other.tool" }, input: { entityId: "lock.x" } }),
    ).toEqual({ decision: "require_approval", reason: "medium_risk_needs_approval" });
  });
});
