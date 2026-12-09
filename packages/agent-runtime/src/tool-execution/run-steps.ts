import type { PolicyOutcome, ToolRejectionReason } from "@anton/domain";
import type { ToolInputIssue } from "@anton/tool-registry";
import type { ExecutionDraft, Step } from "./contracts.js";

export type StepsOutcome =
  | { readonly kind: "continue"; readonly draft: ExecutionDraft }
  | {
      readonly kind: "reject";
      readonly reason: ToolRejectionReason;
      readonly issues?: readonly ToolInputIssue[];
      readonly policy?: PolicyOutcome;
      /** The draft the rejecting step saw, so the caller knows what was resolved by then. */
      readonly draft: ExecutionDraft;
    };

/** Chain of Responsibility: runs the steps in order and stops at the first rejection. */
export async function runSteps(
  steps: readonly Step[],
  initial: ExecutionDraft,
): Promise<StepsOutcome> {
  let draft = initial;
  for (const step of steps) {
    const result = await step(draft);
    if (result.kind === "reject") {
      return {
        kind: "reject",
        reason: result.reason,
        draft,
        ...(result.issues === undefined ? {} : { issues: result.issues }),
        ...(result.policy === undefined ? {} : { policy: result.policy }),
      };
    }
    draft = result.draft;
  }
  return { kind: "continue", draft };
}
