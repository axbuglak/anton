import type { JsonObject } from "@anton/domain";
import { z } from "zod";
import { deepFreeze } from "./freeze.js";
import { ToolRegistryError } from "./tool-errors.js";
import { snapshotInputSchema } from "./json-snapshot.js";

const JSON_SCHEMA_OPTIONS = {
  // The model sends the pre-parse shape, so defaults and transforms stay out of the schema.
  io: "input",
  target: "draft-7",
  unrepresentable: "throw",
  cycles: "throw",
  reused: "inline",
} as const;

type SchemaNode = { readonly [keyword: string]: unknown };

// Keywords whose value is a map of name to sub-schema, and keywords whose value is a sub-schema
// or an array of them. Everything else (`default`, `const`, `enum`, ...) is data, not schema.
const SCHEMA_MAP_KEYWORDS = ["properties", "patternProperties"] as const;
const SCHEMA_KEYWORDS = [
  "items",
  "additionalItems",
  "additionalProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "anyOf",
  "oneOf",
  "allOf",
] as const;
const REFERENCE_KEYWORDS = ["$ref", "$defs", "definitions"] as const;

/**
 * Derives the model-facing JSON Schema from a Zod object (single source of truth).
 *
 * What Zod 4 really emits under `io: "input"` (verified, see derive-input-schema.test.ts):
 * `z.object` emits NO `additionalProperties` (so extra keys would pass the model's own schema),
 * `z.strictObject` emits `false`, `z.looseObject` and `.passthrough()` emit `{}`, `.catchall(x)`
 * and `z.record` emit a schema. Only `false` is accepted, on every object node, so a tool author
 * must write `z.strictObject` at every level and `parseInput` rejects extra model-supplied keys.
 *
 * Also rejected: `$ref`, `$defs` and `definitions` (shared schemas are inlined, never
 * referenced), anything Zod cannot represent (Date, Map, bigint, function, custom, undefined,
 * NaN), cycles, and schemas over the depth or byte limits. The error is always the fixed
 * ToolRegistryError("invalid_tool_definition"): Zod's own message is never passed on.
 */
export function deriveInputSchema(schema: z.ZodObject): JsonObject {
  // The same walker as validateToolMetadata: bounds, string and key lengths, hidden characters.
  // It returns a private copy, so the frozen result shares nothing with Zod's internal state and
  // the checks below see exactly the copy that is returned.
  const derived = snapshotInputSchema(toPlainJsonSchema(schema));
  if (derived === undefined) throw invalidDefinition();
  // Bounded depth makes the recursive walk below safe.
  if (!isStrictObjectRoot(derived) || !isFreeOfLooseNodes(derived)) throw invalidDefinition();
  return deepFreeze(derived);
}

function invalidDefinition(): ToolRegistryError {
  return new ToolRegistryError("invalid_tool_definition");
}

function toPlainJsonSchema(schema: z.ZodObject): unknown {
  try {
    const derived: Record<string, unknown> = { ...z.toJSONSchema(schema, JSON_SCHEMA_OPTIONS) };
    delete derived["$schema"];
    return derived;
  } catch {
    // Zod's message can quote schema internals, and a hostile schema can throw anything.
    throw invalidDefinition();
  }
}

function isStrictObjectRoot(root: JsonObject): boolean {
  return root["type"] === "object";
}

function isFreeOfLooseNodes(node: SchemaNode): boolean {
  if (REFERENCE_KEYWORDS.some((keyword) => keyword in node)) return false;
  if (isObjectNode(node) && node["additionalProperties"] !== false) return false;
  return childSchemas(node).every(isFreeOfLooseNodes);
}

function isObjectNode(node: SchemaNode): boolean {
  return node["type"] === "object" || "properties" in node;
}

function isSchemaNode(value: unknown): value is SchemaNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function childSchemas(node: SchemaNode): SchemaNode[] {
  const children: SchemaNode[] = [];
  for (const keyword of SCHEMA_MAP_KEYWORDS) {
    const map = node[keyword];
    if (isSchemaNode(map)) children.push(...Object.values(map).filter(isSchemaNode));
  }
  for (const keyword of SCHEMA_KEYWORDS) {
    const value = node[keyword];
    if (Array.isArray(value)) children.push(...value.filter(isSchemaNode));
    else if (isSchemaNode(value)) children.push(value);
  }
  return children;
}
