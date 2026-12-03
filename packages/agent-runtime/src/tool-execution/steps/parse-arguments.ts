import { CanonicalJsonError, canonicalJson } from "@anton/domain";
import type { JsonObject } from "@anton/domain";
import type { ToolInputIssue, ToolInputResult, ValidatedInput } from "@anton/tool-registry";
import type { Step } from "../contracts.js";
import { hashArguments } from "../argument-hash.js";
import { requireTool } from "./require-draft-fields.js";

const NOT_AN_OBJECT: readonly ToolInputIssue[] = [{ path: "", message: "Expected an object." }];

function isPlainObjectLike(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `ValidatedInput` is a brand over the value `parseInput` produced, which for every tool built by
 * `defineTool` is a plain JSON object (ADR-0021). Reading it as `unknown` needs no cast: the
 * caller narrows it with `isPlainObjectLike`, and `canonicalJson` rejects anything that is not
 * plain JSON data, so a brand over a non-JSON value is refused instead of trusted.
 */
function readValidatedInput(validated: ValidatedInput): unknown {
  return validated;
}

function parseWithTool(
  parse: (raw: unknown) => ToolInputResult,
  raw: unknown,
): ToolInputResult | undefined {
  try {
    return parse(raw);
  } catch {
    // A tool whose parser throws cannot vouch for its input. The error text may quote the
    // arguments, so it is dropped. The call is refused and no tool code runs.
    return undefined;
  }
}

/**
 * Step 2. Runs the tool's own `parseInput` (never a cast), then hashes the PARSED value, because
 * that is what the tool will see and what an approval must bind to (ADR-0022).
 */
export const parseArguments: Step = (draft) => {
  const tool = requireTool(draft);
  const { implementation } = draft;
  if (implementation === undefined) throw new Error("The pipeline has no tool implementation.");
  if (!isPlainObjectLike(draft.call.arguments)) {
    return { kind: "reject", reason: "invalid_arguments", issues: NOT_AN_OBJECT };
  }
  const result = parseWithTool(
    implementation.parseInput.bind(implementation),
    draft.call.arguments,
  );
  if (result === undefined) return { kind: "reject", reason: "invalid_arguments" };
  if (!result.ok) return { kind: "reject", reason: "invalid_arguments", issues: result.issues };

  const input = readValidatedInput(result.value);
  if (!isPlainObjectLike(input)) {
    return { kind: "reject", reason: "invalid_arguments", issues: NOT_AN_OBJECT };
  }
  let canonical: string;
  try {
    canonical = canonicalJson(input);
  } catch (error) {
    if (error instanceof CanonicalJsonError) return { kind: "reject", reason: "invalid_arguments" };
    throw error;
  }
  return {
    kind: "continue",
    draft: {
      ...draft,
      validated: result.value,
      input,
      argumentsHash: hashArguments(tool.id, canonical),
    },
  };
};
