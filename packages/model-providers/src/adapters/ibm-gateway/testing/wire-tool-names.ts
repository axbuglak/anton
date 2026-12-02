/**
 * How the mock gateway sees tool names: OpenAI-style function names allow no `.`, so the dotted
 * internal ID `obsidian.search` travels as `obsidian__search` (ADR-0007).
 *
 * This is deliberately a second, independent copy of the rule. The mock plays the gateway, so it
 * must not import the encoder of the code under test, or a bug there would cancel itself out.
 */
const INTERNAL_SEPARATOR = ".";
const WIRE_SEPARATOR = "__";

/** The name the gateway echoes back for a tool the request offered under `internalName`. */
export function encodeToolName(internalName: string): string {
  return internalName.replaceAll(INTERNAL_SEPARATOR, WIRE_SEPARATOR);
}

/** The internal ID behind a wire name. Only valid for the conformance tool names, which have no `__`. */
export function decodeToolName(wireName: string): string {
  return wireName.replaceAll(WIRE_SEPARATOR, INTERNAL_SEPARATOR);
}

/** What a gateway accepts as a function name. A dot or a space here is a bug in the adapter. */
export const WIRE_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
