import type { PolicyDecision, PolicyGate } from "./contracts.js";

const ALLOWED_RISK = "low";

/** P3-03 stand-in: low risk runs, everything else is denied. P5-01 replaces it. */
export function createDefaultPolicyGate(): PolicyGate {
  return {
    evaluate({ tool }): PolicyDecision {
      return tool.risk === ALLOWED_RISK
        ? { decision: "allow" }
        : { decision: "deny", reason: "risk_not_allowed" };
    },
  };
}
