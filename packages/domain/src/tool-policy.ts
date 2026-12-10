/** Risk tiers from spec 9.4. The tool declares its default tier, the policy engine decides. */
export const RISK_LEVELS = ["low", "medium", "high"] as const;

export type RiskLevel = (typeof RISK_LEVELS)[number];

/** Permission names from spec 9.3. A tool declares what it needs, policy decides what a run has. */
export const PERMISSIONS = [
  "memory.read",
  "memory.write",
  "files.read",
  "files.write",
  "schedule.write",
  "email.read",
  "email.send",
  "homeassistant.read",
  "homeassistant.control",
  "browser.read",
  "browser.act",
  "system.execute",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** What the policy engine decides about one tool call (spec 9.4). Closed: the audit row repeats it. */
export const POLICY_DECISIONS = ["allow", "require_approval", "deny"] as const;

export type PolicyDecisionKind = (typeof POLICY_DECISIONS)[number];

/**
 * Why the policy engine decided as it did. Closed and stable: every decision carries exactly one,
 * and the audit row stores it (the SQL CHECK repeats this list, a test links the two). A code
 * names a rule, never an argument value, a path or a tool name.
 */
export const POLICY_REASON_CODES = [
  "low_risk_allowed",
  "medium_risk_allowed",
  "medium_risk_needs_approval",
  "medium_risk_denied",
  "high_risk_needs_approval",
  "high_risk_blocked",
  "system_execute_denied",
  "tool_disabled",
  "override_allowed",
  "override_needs_approval",
  "override_denied",
  "permission_needs_approval",
  "permission_denied",
  "folder_not_allowed",
  "folder_argument_invalid",
  "policy_error",
] as const;

export type PolicyReasonCode = (typeof POLICY_REASON_CODES)[number];

/**
 * Which decision each reason code belongs to. One table, so a pair that cannot happen (an
 * `allow` with `high_risk_blocked`) is refused everywhere a row or an outcome is built. The SQL
 * CHECK repeats it and a test links the two.
 */
export const POLICY_REASON_DECISION: Record<PolicyReasonCode, PolicyDecisionKind> = {
  low_risk_allowed: "allow",
  medium_risk_allowed: "allow",
  override_allowed: "allow",
  medium_risk_needs_approval: "require_approval",
  high_risk_needs_approval: "require_approval",
  override_needs_approval: "require_approval",
  permission_needs_approval: "require_approval",
  medium_risk_denied: "deny",
  high_risk_blocked: "deny",
  system_execute_denied: "deny",
  tool_disabled: "deny",
  override_denied: "deny",
  permission_denied: "deny",
  folder_not_allowed: "deny",
  folder_argument_invalid: "deny",
  policy_error: "deny",
};

/** True when the reason is one that the decision can have. */
export function isConsistentPolicyOutcome(decision: unknown, reason: unknown): boolean {
  return (
    isPolicyDecisionKind(decision) &&
    isPolicyReasonCode(reason) &&
    POLICY_REASON_DECISION[reason] === decision
  );
}

/** One decision with its reason. This is also what an execution row stores. */
export interface PolicyOutcome {
  readonly decision: PolicyDecisionKind;
  readonly reason: PolicyReasonCode;
}

export function isPolicyDecisionKind(value: unknown): value is PolicyDecisionKind {
  return POLICY_DECISIONS.includes(value as PolicyDecisionKind);
}

export function isPolicyReasonCode(value: unknown): value is PolicyReasonCode {
  return POLICY_REASON_CODES.includes(value as PolicyReasonCode);
}
