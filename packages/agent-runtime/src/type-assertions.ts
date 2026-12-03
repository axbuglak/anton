// Compile-time checks. A false condition fails typecheck, so contract drift cannot ship.
import type { ToolDefinition } from "@anton/model-providers";
import type { ModelFacingTool } from "@anton/tool-registry";

export type Assert<TCondition extends true> = TCondition;

/** True when each type is assignable to the other. */
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * The tool-registry cannot import the provider contract, so `ModelFacingTool` is a structural
 * copy of `ToolDefinition` (ADR-0021). The loop passes `listForModel` output to the provider
 * unchanged, so the two must stay interchangeable.
 */
export type ModelFacingToolMatchesToolDefinition = Assert<
  MutuallyAssignable<ModelFacingTool, ToolDefinition>
>;
