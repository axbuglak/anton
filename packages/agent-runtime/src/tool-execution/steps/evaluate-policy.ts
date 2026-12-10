import { isPolicyDecisionKind, isPolicyReasonCode } from "@anton/domain";
import type { AuditSink, JsonObject, PolicyOutcome } from "@anton/domain";
import type { ToolLogger } from "@anton/tool-registry";
import type { ExecutionDraft, PolicyGate, Step, StepResult } from "../contracts.js";
import { readErrorClass } from "../error-class.js";
import { requireParsed } from "./require-draft-fields.js";

const POLICY_FAILED_MESSAGE = "The policy gate failed, so the call was denied";
const POLICY_JUNK_MESSAGE = "The policy gate returned no valid decision, so the call was denied";
// A fixed label: what the gate returned is never logged, because it is not under our control.
const JUNK_DECISION_CLASS = "InvalidPolicyDecision";
const AUDIT_FAILED_MESSAGE = "The policy decision could not be audited, so the call was denied";
const FAIL_CLOSED: PolicyOutcome = { decision: "deny", reason: "policy_error" };

function assertNever(value: never): never {
  // Reachable only through a typing bug, never through gate output (that is validated first).
  throw new Error(`Unhandled policy decision kind: ${JSON.stringify(value)}`);
}

/**
 * Accepts exactly a known decision with a known reason code and returns a fresh copy of those two
 * fields. Anything else is `undefined`, so the caller denies it. Reading the fields can throw
 * (a hostile getter): the caller treats that as a failed gate.
 */
function asKnownOutcome(raw: unknown): PolicyOutcome | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { decision, reason } = raw as { decision?: unknown; reason?: unknown };
  if (!isPolicyDecisionKind(decision) || !isPolicyReasonCode(reason)) return undefined;
  return { decision, reason };
}

/**
 * A deep, frozen JSON copy. The gate gets this instead of the value that will run, so a gate
 * cannot change what executes after the arguments were hashed.
 */
function frozenCopy(input: JsonObject): JsonObject {
  return deepFreeze(JSON.parse(JSON.stringify(input)) as JsonObject);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export interface EvaluatePolicyDeps {
  readonly policy: PolicyGate;
  readonly logger: ToolLogger;
  /** FAIL CLOSED: a decision that cannot be audited is a denial (ADR-0041). */
  readonly audit?: AuditSink;
}

/**
 * Step 5. Asks the policy gate. Fail closed: a gate that throws, rejects, or returns anything
 * that is not exactly a known decision with a known reason is a denial recorded as
 * `policy_error`. Logged by sanitized class or a fixed label only, never by the content of what
 * the gate said.
 *
 * `require_approval` is a rejection HERE (the row records the decision): the executor turns it
 * into a pause only when it was started through `executeOrPause` and has an approval gate, and
 * otherwise it stays a hard stop (P5-03, ADR-0039).
 */
export function createEvaluatePolicyStep(deps: EvaluatePolicyDeps): Step {
  const deny = (draft: ExecutionDraft, toolId: string, errorClass: string, message: string) => {
    deps.logger.error({ runId: draft.scope.runId, toolId, errorClass }, message);
    // The gate itself failed: the denial is still a decision worth keeping. Best effort, because
    // the audit sink may be the very thing that failed (a denial needs no audit to stay a denial).
    if (draft.argumentsHash !== undefined) {
      deps.audit?.recordTelemetry({
        type: "policy.decision",
        actor: "system",
        resourceType: "run",
        resourceId: draft.scope.runId,
        runId: draft.scope.runId,
        metadata: {
          toolId,
          argumentsHash: draft.argumentsHash,
          decision: FAIL_CLOSED.decision,
          reason: FAIL_CLOSED.reason,
        },
      });
    }
    return { kind: "reject", reason: "policy_denied", policy: FAIL_CLOSED } as const;
  };

  return async (draft): Promise<StepResult> => {
    const { tool, input, argumentsHash } = requireParsed(draft);
    let outcome: PolicyOutcome | undefined;
    try {
      const raw: unknown = await deps.policy.evaluate({
        tool,
        input: frozenCopy(input),
        argumentsHash,
        runId: draft.scope.runId,
        conversationId: draft.scope.conversationId,
      });
      outcome = asKnownOutcome(raw);
    } catch (error) {
      return deny(draft, tool.id, readErrorClass(error), POLICY_FAILED_MESSAGE);
    }
    if (outcome === undefined) {
      return deny(draft, tool.id, JUNK_DECISION_CLASS, POLICY_JUNK_MESSAGE);
    }
    try {
      deps.audit?.record({
        type: "policy.decision",
        actor: "system",
        resourceType: "run",
        resourceId: draft.scope.runId,
        runId: draft.scope.runId,
        metadata: {
          toolId: tool.id,
          argumentsHash,
          decision: outcome.decision,
          reason: outcome.reason,
        },
      });
    } catch (error) {
      return deny(draft, tool.id, readErrorClass(error), AUDIT_FAILED_MESSAGE);
    }
    switch (outcome.decision) {
      case "allow":
        // A tool that still lacks its permission can only run through an approval: an `allow`
        // (a policy file loosened it) must not turn into a grant (ADR-0037, ADR-0039).
        if (draft.pendingGrant === true) return { kind: "reject", reason: "permission_denied" };
        return { kind: "continue", draft: { ...draft, policy: outcome } };
      case "deny":
      case "require_approval":
        return { kind: "reject", reason: "policy_denied", policy: outcome };
      default:
        return assertNever(outcome.decision);
    }
  };
}
