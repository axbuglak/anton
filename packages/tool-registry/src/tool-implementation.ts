import type { JsonValue } from "@anton/domain";
import type { ToolMetadata } from "./tool-metadata.js";
import type { ToolContext } from "./tool-context.js";

declare const validatedInputBrand: unique symbol;

/**
 * Tool arguments that passed `parseInput`. The brand means only `parseInput` can produce one,
 * so `execute` cannot be reached with unvalidated model output.
 */
export type ValidatedInput = { readonly [validatedInputBrand]: true };

/** `path` is a schema path such as `timezone`; `message` never contains the rejected value. */
export interface ToolInputIssue {
  readonly path: string;
  readonly message: string;
}

export type ToolInputResult =
  | { readonly ok: true; readonly value: ValidatedInput }
  | { readonly ok: false; readonly issues: readonly ToolInputIssue[] };

export interface ToolImplementation {
  parseInput(raw: unknown): ToolInputResult;
  execute(input: ValidatedInput, context: ToolContext): Promise<JsonValue>;
}

export interface DefinedTool {
  readonly metadata: ToolMetadata;
  readonly implementation: ToolImplementation;
}
