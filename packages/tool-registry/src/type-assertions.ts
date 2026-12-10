// Compile-time checks. A false condition fails typecheck, so contract drift cannot ship.
import type { JsonObject } from "@anton/domain";
import type { ModelFacingTool, ToolCatalog, ToolRegistry } from "./tool-catalog.js";
import type { ToolContext } from "./tool-context.js";
import type { ToolMetadata } from "./tool-metadata.js";

export type Assert<TCondition extends true> = TCondition;

/** True when each type is assignable to the other. */
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** A tool receives exactly these five fields: no database, secrets, registry or policy. */
export type ToolContextKeysAreExact = Assert<
  MutuallyAssignable<keyof ToolContext, "runId" | "conversationId" | "signal" | "logger" | "clock">
>;

/** The runtime sees the read side only: it cannot add a tool or flip `enabled`. */
type CatalogWriteMethods = Extract<keyof ToolCatalog, "register" | "setEnabled" | "unregister">;
export type ToolCatalogIsReadOnly = Assert<MutuallyAssignable<CatalogWriteMethods, never>>;

/** The registry is the write side and extends the catalog. */
export type ToolRegistryExtendsCatalog = Assert<
  [ToolRegistry] extends [ToolCatalog] ? true : false
>;
export type ToolRegistryHasWriteMethods = Assert<
  MutuallyAssignable<
    Extract<keyof ToolRegistry, "register" | "setEnabled" | "unregister">,
    "register" | "setEnabled" | "unregister"
  >
>;

/** The model sees a name, a description and a schema. No risk, permissions or implementation. */
export type ModelFacingToolKeysAreExact = Assert<
  MutuallyAssignable<keyof ModelFacingTool, "name" | "description" | "inputSchema">
>;

/** Metadata has no function-valued field, so it can be stored, sent and compared as JSON. */
type FunctionValuedKeys = {
  [K in keyof ToolMetadata]-?: Required<ToolMetadata>[K] extends (...args: never[]) => unknown
    ? K
    : never;
}[keyof ToolMetadata];
export type ToolMetadataHasNoFunctions = Assert<MutuallyAssignable<FunctionValuedKeys, never>>;

/**
 * Every field type is JSON. Checked on a mapped shape because an interface has no index
 * signature, and with `category` required because an absent optional field is not `undefined` in JSON.
 */
type ToolMetadataShape = { [K in keyof Required<ToolMetadata>]: Required<ToolMetadata>[K] };
export type ToolMetadataIsJsonSerializable = Assert<
  [ToolMetadataShape] extends [JsonObject] ? true : false
>;

/** The field list is part of the contract. Adding a field is a deliberate change here. */
export type ToolMetadataKeysAreExact = Assert<
  MutuallyAssignable<
    keyof ToolMetadata,
    | "id"
    | "name"
    | "description"
    | "inputSchema"
    | "risk"
    | "permissions"
    | "timeoutMs"
    | "enabled"
    | "source"
    | "version"
    | "category"
    | "keywords"
  >
>;
