import { CanonicalJsonError, RepositoryError, canonicalJson } from "@anton/domain";
import type {
  IdGenerator,
  JsonObject,
  ToolExecutionRepository,
  ToolRejectionReason,
} from "@anton/domain";
import type { ToolCatalog, ValidatedInput } from "@anton/tool-registry";
import { hashArguments } from "../argument-hash.js";
import { ToolPipelineError } from "../contracts.js";
import type { ExecutionDraft } from "../contracts.js";
import { createSingleUse } from "../single-use.js";
import type { SingleUse } from "../single-use.js";
import { recordTerminalCall } from "../terminal-recorder.js";
import { requireParsed } from "./require-draft-fields.js";

export interface FinalGuardDeps {
  readonly catalog: ToolCatalog;
  readonly executions: ToolExecutionRepository;
  readonly ids: IdGenerator;
}

export type FinalGuardResult =
  | {
      readonly kind: "proceed";
      readonly executionId: string;
      readonly input: SingleUse<ValidatedInput>;
    }
  /** Recorded as `rejected`, or not recorded at all for `duplicate_call`. */
  | {
      readonly kind: "rejected";
      readonly executionId: string;
      readonly reason: Extract<
        ToolRejectionReason,
        "disabled" | "duplicate_call" | "invalid_arguments" | "policy_denied"
      >;
    }
  | { readonly kind: "cancelled"; readonly executionId: string };

const MAX_IDEMPOTENCY_KEY_LENGTH = 100;

/**
 * Throws `ToolPipelineError` for a key the repository would refuse (too long, or a call ordinal
 * that is not a positive safe integer): no row, so no run.
 */
export function idempotencyKeyFor(runId: string, callOrdinal: number): string {
  if (!Number.isSafeInteger(callOrdinal) || callOrdinal < 1) {
    throw new ToolPipelineError("intent_not_recorded");
  }
  const key = `${runId}:${String(callOrdinal)}`;
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw new ToolPipelineError("intent_not_recorded");
  return key;
}

/**
 * The value that will run must still be the value that was hashed (and approved). A tool parser
 * that kept its result object could change it while an async step was waiting.
 */
function inputStillMatchesHash(
  tool: { readonly id: string },
  input: JsonObject,
  hash: string,
): boolean {
  try {
    return hashArguments(tool.id, canonicalJson(input)) === hash;
  } catch (error) {
    if (error instanceof CanonicalJsonError) return false;
    throw error;
  }
}

/**
 * The last check before `execute`. It is deliberately synchronous: JavaScript cannot switch to
 * other code between the late `enabled` re-check below and the caller starting the tool, as long
 * as the caller does not `await` between them (ADR-0022, ADR-0021 "check as late as possible").
 * Order: input still matches its hash, abort, live `enabled`, then the intent row. Nothing runs
 * without an intent row.
 *
 * P5-03 inserts the approval consume (compare-and-set of the single-use approval) before the
 * intent row, inside this same synchronous stretch.
 */
export function runFinalGuard(deps: FinalGuardDeps, draft: ExecutionDraft): FinalGuardResult {
  const { tool, argumentsHash, validated, input } = requireParsed(draft);
  const policy = draft.policy === undefined ? {} : { policy: draft.policy };

  const { scope } = draft;
  const executionId = deps.ids.next("exec");
  const idempotencyKey = idempotencyKeyFor(scope.runId, scope.callOrdinal);

  // Defense in depth: only a call the policy step explicitly allowed may start. A draft that
  // reaches here without that (a wiring mistake, a future step order change) is refused and
  // recorded as a policy failure, never run.
  if (draft.policy?.decision !== "allow") {
    const recorded = recordTerminalCall(deps.executions, {
      id: executionId,
      runId: scope.runId,
      idempotencyKey,
      toolId: tool.id,
      argumentsHash,
      outcome: { status: "rejected", reason: "policy_denied" },
      policy: draft.policy ?? { decision: "deny", reason: "policy_error" },
    });
    return {
      kind: "rejected",
      executionId,
      reason: recorded.kind === "duplicate" ? "duplicate_call" : "policy_denied",
    };
  }

  if (!inputStillMatchesHash(tool, input, argumentsHash)) {
    const recorded = recordTerminalCall(deps.executions, {
      id: executionId,
      runId: scope.runId,
      idempotencyKey,
      toolId: tool.id,
      argumentsHash,
      outcome: { status: "rejected", reason: "invalid_arguments" },
      ...policy,
    });
    return {
      kind: "rejected",
      executionId,
      reason: recorded.kind === "duplicate" ? "duplicate_call" : "invalid_arguments",
    };
  }

  if (scope.signal.aborted) {
    const recorded = recordTerminalCall(deps.executions, {
      id: executionId,
      runId: scope.runId,
      idempotencyKey,
      toolId: tool.id,
      argumentsHash,
      outcome: { status: "cancelled" },
      ...policy,
    });
    return recorded.kind === "duplicate"
      ? { kind: "rejected", executionId, reason: "duplicate_call" }
      : { kind: "cancelled", executionId };
  }

  // The live flag, not the metadata snapshot from resolve time: a policy gate may have awaited.
  if (deps.catalog.get(tool.id)?.enabled !== true) {
    const recorded = recordTerminalCall(deps.executions, {
      id: executionId,
      runId: scope.runId,
      idempotencyKey,
      toolId: tool.id,
      argumentsHash,
      outcome: { status: "rejected", reason: "disabled" },
      ...policy,
    });
    return {
      kind: "rejected",
      executionId,
      reason: recorded.kind === "duplicate" ? "duplicate_call" : "disabled",
    };
  }

  try {
    deps.executions.begin({
      id: executionId,
      runId: scope.runId,
      idempotencyKey,
      toolId: tool.id,
      argumentsHash,
      ...policy,
    });
  } catch (error) {
    if (error instanceof RepositoryError && error.code === "duplicate_tool_execution") {
      return { kind: "rejected", executionId, reason: "duplicate_call" };
    }
    // Fail closed: the cause is dropped because a storage error can quote row content.
    throw new ToolPipelineError("intent_not_recorded");
  }
  return { kind: "proceed", executionId, input: createSingleUse(validated) };
}
