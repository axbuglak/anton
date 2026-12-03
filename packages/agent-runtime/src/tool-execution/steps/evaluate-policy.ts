import type { JsonObject } from "@anton/domain";
import type { ToolLogger } from "@anton/tool-registry";
import type { PolicyDecision, PolicyGate, Step } from "../contracts.js";
import { readErrorClass } from "../error-class.js";
import { requireParsed } from "./require-draft-fields.js";

const POLICY_FAILED_MESSAGE = "The policy gate failed, so the call was denied";
const POLICY_JUNK_MESSAGE = "The policy gate returned no valid decision, so the call was denied";
// A fixed label: what the gate returned is never logged, because it is not under our control.
const JUNK_DECISION_CLASS = "InvalidPolicyDecision";

/**
 * Every decision kind the application knows. A `Record` keyed by the union makes the compiler
 * refuse a new kind (P5-01 `require_approval`) until it is listed here and handled below.
 */
const KNOWN_DECISION_KINDS: Record<PolicyDecision["decision"], true> = { allow: true, deny: true };

function assertNever(value: never): never {
  // Reachable only through a typing bug, never through gate output (that is validated first).
  throw new Error(`Unhandled policy decision kind: ${JSON.stringify(value)}`);
}

/** Anything that is not a known decision kind is `undefined`, so the caller can deny it. */
function asKnownDecision(raw: unknown): PolicyDecision | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const kind: unknown = (raw as { decision?: unknown }).decision;
  if (typeof kind !== "string" || !Object.hasOwn(KNOWN_DECISION_KINDS, kind)) return undefined;
  // The kind is one of the keys above, and the policy step never reads any other field.
  return raw as PolicyDecision;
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
}

/**
 * Step 5. Asks the policy gate. Fail closed: a gate that throws, rejects, or returns anything
 * that is not exactly a known decision is a denial. Logged by sanitized class or a fixed label
 * only, never by the content of what the gate said.
 *
 * P5-01 adds `require_approval` to `PolicyDecision`. `KNOWN_DECISION_KINDS` and the
 * `assertNever` default then stop the build, which is the place that must pause the run for
 * approval.
 */
export function createEvaluatePolicyStep(deps: EvaluatePolicyDeps): Step {
  const deny = (
    draft: Parameters<Step>[0],
    toolId: string,
    errorClass: string,
    message: string,
  ) => {
    deps.logger.error({ runId: draft.scope.runId, toolId, errorClass }, message);
    return { kind: "reject", reason: "policy_denied" } as const;
  };

  return async (draft) => {
    const { tool, input, argumentsHash } = requireParsed(draft);
    let decision: PolicyDecision | undefined;
    try {
      const raw: unknown = await deps.policy.evaluate({
        tool,
        input: frozenCopy(input),
        argumentsHash,
        runId: draft.scope.runId,
        conversationId: draft.scope.conversationId,
      });
      decision = asKnownDecision(raw);
    } catch (error) {
      return deny(draft, tool.id, readErrorClass(error), POLICY_FAILED_MESSAGE);
    }
    if (decision === undefined) {
      return deny(draft, tool.id, JUNK_DECISION_CLASS, POLICY_JUNK_MESSAGE);
    }
    switch (decision.decision) {
      case "allow":
        return { kind: "continue", draft };
      case "deny":
        return { kind: "reject", reason: "policy_denied" };
      default:
        return assertNever(decision);
    }
  };
}
