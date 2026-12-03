import type { JsonObject } from "@anton/domain";
import type { ToolImplementation, ToolMetadata, ValidatedInput } from "@anton/tool-registry";
import type { ExecutionDraft } from "../contracts.js";

/**
 * The step order is fixed in `createToolExecutor`, so a missing field is a wiring bug, not a bad
 * call. It throws a plain error with a fixed text and never reaches the model.
 */
const WIRING_MESSAGE = "A pipeline step ran before the step that provides its input.";

export function requireTool(draft: ExecutionDraft): ToolMetadata {
  if (draft.tool === undefined) throw new Error(WIRING_MESSAGE);
  return draft.tool;
}

export interface ParsedDraft {
  readonly tool: ToolMetadata;
  readonly implementation: ToolImplementation;
  readonly validated: ValidatedInput;
  readonly input: JsonObject;
  readonly argumentsHash: string;
}

export function requireParsed(draft: ExecutionDraft): ParsedDraft {
  const { tool, implementation, validated, input, argumentsHash } = draft;
  if (
    tool === undefined ||
    implementation === undefined ||
    validated === undefined ||
    input === undefined ||
    argumentsHash === undefined
  ) {
    throw new Error(WIRING_MESSAGE);
  }
  return { tool, implementation, validated, input, argumentsHash };
}
