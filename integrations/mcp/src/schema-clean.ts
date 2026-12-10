import type { JsonObject, JsonValue } from "@anton/domain";

const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_TEXT_CHARS = 200;
const MAX_VALUE_TEXT_CHARS = 100;
const MAX_ENUM_MEMBERS = 100;
const MAX_REQUIRED = 100;
// Property names are shown to the model: identifier-like only, so a name cannot carry a sentence.
const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
// Text the model reads must not hide anything (same classes as the tool registry rejects).
const HIDDEN_TEXT =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u{3164}\u{115f}\u{1160}\u{ffa0}\u{2800}\u{2028}\u{2029}]/gu;

const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const FORMATS = new Set(["date-time", "date", "time", "email", "uri", "uuid"]);
const NUMBER_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);
// No validation value, or replaced by local rules (a default would add arguments the model never
// sent, and an approval binds to exactly what was sent). Dropped silently.
const IGNORED_KEYWORDS = new Set(["$schema", "$comment", "default", "examples"]);
const SCHEMA_LIST_KEYWORDS = new Set(["anyOf", "oneOf", "allOf"]);

/** Hidden characters become spaces, runs of whitespace collapse, the result is capped. */
export function cleanUntrustedText(text: string, maxChars: number): string {
  const cleaned = text.replace(HIDDEN_TEXT, " ").replace(/\s+/g, " ").trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Unsupported extends Error {}

/**
 * Copies a server-declared input schema into a cleaned schema built from an ALLOWLIST of
 * keywords, or returns undefined when the tool must not be offered: the root is not an object
 * schema, any keyword outside the list appears (`pattern`, `$ref`, `dependencies`, `x-*`,
 * `contentSchema`, ...), a name or value is not plain, or the nesting is too deep. Descriptions,
 * titles and enum or const strings are sanitized and capped. Objects are closed
 * (`additionalProperties: false`) like every native tool schema. The result is the ONE schema
 * that both the model and the validator see.
 */
export function cleanInputSchema(raw: unknown): JsonObject | undefined {
  if (!isRecord(raw) || raw["type"] !== "object") return undefined;
  try {
    return { ...cleanNode(raw, 1), additionalProperties: false };
  } catch (error) {
    if (error instanceof Unsupported) return undefined;
    throw error;
  }
}

function cleanNode(node: unknown, depth: number): JsonObject {
  if (depth > MAX_SCHEMA_DEPTH || !isRecord(node)) throw new Unsupported();
  const entries: [string, JsonValue][] = [];
  for (const [key, value] of Object.entries(node)) {
    if (IGNORED_KEYWORDS.has(key)) continue;
    entries.push([key, cleanKeyword(key, value, depth)]);
  }
  const isObject = node["type"] === "object";
  if (isObject && "properties" in node && !("additionalProperties" in node)) {
    entries.push(["additionalProperties", false]);
  }
  // fromEntries defines own properties, so a key such as `__proto__` stays plain data.
  return Object.fromEntries(entries);
}

function cleanKeyword(key: string, value: unknown, depth: number): JsonValue {
  if (key === "type") return cleanType(value);
  if (key === "description" || key === "title") {
    return typeof value === "string" ? cleanUntrustedText(value, MAX_SCHEMA_TEXT_CHARS) : null;
  }
  if (key === "properties") return cleanProperties(value, depth);
  if (key === "required") return cleanRequired(value);
  if (key === "items") return cleanNode(value, depth + 1);
  if (key === "additionalProperties") {
    if (value !== false) throw new Unsupported();
    return false;
  }
  if (key === "enum") return cleanEnum(value);
  if (key === "const") return cleanScalar(value);
  if (key === "format") {
    if (typeof value !== "string" || !FORMATS.has(value)) throw new Unsupported();
    return value;
  }
  if (NUMBER_KEYWORDS.has(key)) return cleanNumber(value);
  if (SCHEMA_LIST_KEYWORDS.has(key)) {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ENUM_MEMBERS) {
      throw new Unsupported();
    }
    return value.map((sub: unknown) => cleanNode(sub, depth + 1));
  }
  throw new Unsupported();
}

function cleanType(value: unknown): JsonValue {
  const names = Array.isArray(value) ? (value as unknown[]) : [value];
  if (names.length === 0 || names.length > JSON_TYPES.size) throw new Unsupported();
  for (const name of names) {
    if (typeof name !== "string" || !JSON_TYPES.has(name)) throw new Unsupported();
  }
  return value as JsonValue;
}

function cleanProperties(value: unknown, depth: number): JsonObject {
  if (!isRecord(value)) throw new Unsupported();
  const names = Object.keys(value);
  if (names.some((name) => !PROPERTY_NAME.test(name))) throw new Unsupported();
  return Object.fromEntries(
    names.map((name): [string, JsonValue] => [name, cleanNode(value[name], depth + 1)]),
  );
}

function cleanRequired(value: unknown): JsonValue {
  if (!Array.isArray(value) || value.length > MAX_REQUIRED) throw new Unsupported();
  return value.map((name: unknown) => {
    if (typeof name !== "string" || !PROPERTY_NAME.test(name)) throw new Unsupported();
    return name;
  });
}

function cleanNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Unsupported();
  return value;
}

function cleanScalar(value: unknown): JsonValue {
  if (typeof value === "string") return cleanUntrustedText(value, MAX_VALUE_TEXT_CHARS);
  if (typeof value === "boolean" || value === null) return value;
  return cleanNumber(value);
}

function cleanEnum(value: unknown): JsonValue {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ENUM_MEMBERS) {
    throw new Unsupported();
  }
  return value.map((member: unknown) => cleanScalar(member));
}
