import type { JsonValue, Permission, RiskLevel } from "@anton/domain";
import type { z } from "zod";
import { deriveInputSchema } from "./derive-input-schema.js";
import { deepFreeze } from "./freeze.js";
import { snapshotJson } from "./json-snapshot.js";
import type { SnapshotLimits } from "./json-snapshot.js";
import { MAX_TOOL_RESULT_CHARS } from "./limits.js";
import { ToolRegistryError } from "./tool-errors.js";
import type { ToolContext } from "./tool-context.js";
import type {
  DefinedTool,
  ToolImplementation,
  ToolInputIssue,
  ToolInputResult,
  ValidatedInput,
} from "./tool-implementation.js";
import { validateToolMetadata } from "./tool-metadata.js";

export interface DefineToolSpec<S extends z.ZodObject, O extends JsonValue> {
  readonly id: string;
  readonly description: string;
  /** Single source of truth: the JSON Schema and `parseInput` both come from this. */
  readonly input: S;
  readonly risk: RiskLevel;
  readonly permissions: readonly Permission[];
  readonly timeoutMs: number;
  readonly execute: (input: z.output<S>, context: ToolContext) => Promise<O>;
  readonly name?: string;
  /** Defaults to true. */
  readonly enabled?: boolean;
  /** Defaults to "1.0.0". */
  readonly version?: string;
  readonly category?: string;
  readonly keywords?: readonly string[];
  /** Optional check of what `execute` returns before it leaves the tool. */
  readonly output?: z.ZodType<O>;
}

const MAX_ISSUES = 10;
const MAX_ISSUE_MESSAGE_LENGTH = 200;
const MAX_ISSUE_PATH_SEGMENT_LENGTH = 64;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 100_000;
const SAFE_PATH_SEGMENT = /^[\p{L}\p{N}_$-]+$/u;
const UNKNOWN_PATH_SEGMENT = "?";

const OUTPUT_INVALID_MESSAGE = "The tool returned a result that does not match its output schema.";
const OUTPUT_NOT_JSON_MESSAGE = "The tool returned a result that is not plain JSON.";
const OUTPUT_TOO_LARGE_MESSAGE = "The tool returned a result that is too large.";
const INPUT_UNCHECKABLE_MESSAGE = "The input could not be checked.";

/**
 * Both the parsed input and the tool result are copied into plain JSON once, within these limits.
 * Hidden-character checks do not apply: model arguments and tool output may hold any text.
 */
const JSON_COPY_LIMITS: SnapshotLimits = {
  maxDepth: MAX_JSON_DEPTH,
  maxNodes: MAX_JSON_NODES,
  maxTotalChars: MAX_TOOL_RESULT_CHARS,
  rejectHiddenText: false,
};

const OUTPUT_MESSAGES: Record<ToolOutputError["reason"], string> = {
  output_schema_mismatch: OUTPUT_INVALID_MESSAGE,
  output_not_json: OUTPUT_NOT_JSON_MESSAGE,
  output_too_large: OUTPUT_TOO_LARGE_MESSAGE,
};

/**
 * A tool bug, not a bad definition and not bad model input: `execute` returned something the
 * tool itself promised not to return. The message is fixed and never contains the result.
 */
export class ToolOutputError extends Error {
  readonly reason: "output_schema_mismatch" | "output_not_json" | "output_too_large";

  constructor(reason: ToolOutputError["reason"]) {
    super(OUTPUT_MESSAGES[reason]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.reason = reason;
  }
}

/** Builds a native tool (source "native"). Throws ToolRegistryError("invalid_tool_definition"). */
export function defineTool<S extends z.ZodObject, O extends JsonValue>(
  spec: DefineToolSpec<S, O>,
): DefinedTool {
  try {
    return buildTool(spec);
  } catch (error) {
    if (error instanceof ToolRegistryError) throw error;
    // A hostile getter or a broken schema can throw anything, and its message may quote input.
    throw new ToolRegistryError("invalid_tool_definition");
  }
}

function buildTool<S extends z.ZodObject, O extends JsonValue>(
  spec: DefineToolSpec<S, O>,
): DefinedTool {
  // The spec is read exactly once. Everything below uses these locals, so a caller that mutates
  // the spec object (or has getters on it) after this point cannot change what runs.
  const {
    id,
    description,
    input,
    risk,
    permissions,
    timeoutMs,
    execute,
    name,
    enabled,
    version,
    category,
    keywords,
    output,
  } = spec;
  if (typeof execute !== "function") throw new ToolRegistryError("invalid_tool_definition");
  const metadata = validateToolMetadata({
    id,
    description,
    // Derived exactly once: this is the schema the model sees and the one `parseInput` enforces.
    inputSchema: deriveInputSchema(input),
    risk,
    permissions,
    timeoutMs,
    enabled: enabled ?? true,
    source: "native",
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
    ...(category === undefined ? {} : { category }),
    ...(keywords === undefined ? {} : { keywords }),
  });
  return deepFreeze({ metadata, implementation: buildImplementation(input, execute, output) });
}

function buildImplementation<S extends z.ZodObject, O extends JsonValue>(
  input: S,
  execute: DefineToolSpec<S, O>["execute"],
  output: z.ZodType<O> | undefined,
): ToolImplementation {
  // Values this tool's parseInput produced. `execute` accepts nothing else, so a ValidatedInput
  // forged with a cast, or taken from another tool, never reaches the tool body.
  //
  // Not single-use on purpose: a parsed value is frozen, so running it twice shows the tool the
  // same data. Whether a value may be executed again (retry, approval replay) is a P3-03 decision.
  const validatedByThisTool = new WeakSet<object>();

  return {
    parseInput(raw) {
      const result = parseWithSchema(input, raw);
      if (!result.ok) return result;
      validatedByThisTool.add(result.value);
      // The one documented cast: the brand only says "came out of parseInput".
      return { ok: true, value: result.value as unknown as ValidatedInput };
    },

    async execute(validated, context) {
      if (!validatedByThisTool.has(validated)) {
        throw new ToolRegistryError("invalid_tool_definition");
      }
      // Second documented cast: the WeakSet proves `validated` is this schema's parsed output.
      const result = await execute(validated as unknown as z.output<S>, context);
      return checkOutput(output, result);
    },
  };
}

type ParsedObject = { readonly ok: true; readonly value: object };
type InputFailure = Extract<ToolInputResult, { ok: false }>;

const UNCHECKABLE_INPUT: InputFailure = Object.freeze({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: "", message: INPUT_UNCHECKABLE_MESSAGE })]),
});

/**
 * What `execute` receives is the parsed OUTPUT of the schema (defaults applied, values coerced and
 * transformed), never the raw model input. It is copied into plain JSON and deep-frozen, so:
 * a schema default object is never shared with or frozen by a call, and neither the tool body nor
 * anyone holding the value can change what a second execution would see.
 */
function parseWithSchema(schema: z.ZodObject, raw: unknown): ParsedObject | InputFailure {
  try {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return { ok: false, issues: summarizeIssues(parsed.error.issues) };
    const copy = snapshotJson(parsed.data, JSON_COPY_LIMITS);
    // A `.transform` or `.overwrite` may produce a primitive, an array or a class instance.
    if (!copy.ok || !isJsonObject(copy.value)) return UNCHECKABLE_INPUT;
    return { ok: true, value: deepFreeze(copy.value) };
  } catch {
    // A refinement or transform threw. Its message may quote the input, so it is dropped.
    return UNCHECKABLE_INPUT;
  }
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeIssues(issues: readonly z.core.$ZodIssue[]): ToolInputIssue[] {
  return issues.slice(0, MAX_ISSUES).map((issue) => ({
    path: formatPath(issue.path),
    message: describeIssue(issue).slice(0, MAX_ISSUE_MESSAGE_LENGTH),
  }));
}

/**
 * Path segments are the schema's own property names and array indexes: a model-supplied key that
 * the schema does not know is reported as `unrecognized_keys` with an empty path, so it never
 * reaches this function. A segment is still kept only when it looks like a short plain
 * identifier, because a schema author may use any property name and issues go back to the model.
 */
function formatPath(path: readonly PropertyKey[]): string {
  return path.map(formatPathSegment).join(".");
}

function formatPathSegment(segment: PropertyKey): string {
  if (typeof segment === "number") return String(segment);
  if (typeof segment !== "string") return UNKNOWN_PATH_SEGMENT;
  const isSafe = segment.length <= MAX_ISSUE_PATH_SEGMENT_LENGTH && SAFE_PATH_SEGMENT.test(segment);
  return isSafe ? segment : UNKNOWN_PATH_SEGMENT;
}

/**
 * Messages are built from the issue code and schema-owned facts (expected type, bounds), never
 * from Zod's own `message`: that text quotes unrecognized keys and, for custom refinements,
 * whatever the author wrote.
 */
function describeIssue(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return `Expected ${issue.expected}.`;
    case "unrecognized_keys":
      return "Unexpected property.";
    case "invalid_value":
      return "Not one of the allowed values.";
    case "too_big":
      return `Too big, the maximum is ${String(issue.maximum)}.`;
    case "too_small":
      return `Too small, the minimum is ${String(issue.minimum)}.`;
    case "invalid_format":
      return `Does not match the expected ${issue.format} format.`;
    case "invalid_union":
      return "Does not match any allowed shape.";
    case "not_multiple_of":
      return `Not a multiple of ${String(issue.divisor)}.`;
    default:
      return "Invalid value.";
  }
}

/**
 * The result is copied into plain JSON ONCE (`toJSON` is never called, a getter is read once, a
 * sparse array is rejected before it is walked) and everything after that works on the copy: the
 * output schema, the size cap and the value that is returned.
 *
 * MAX_TOOL_RESULT_CHARS is the hard ceiling for one tool result. P3-03 may apply a lower per-run
 * cap on top of it.
 */
function checkOutput<O extends JsonValue>(schema: z.ZodType<O> | undefined, result: O): JsonValue {
  const copied = toBoundedJson(result);
  if (schema === undefined) return deepFreeze(copied);
  let validated: unknown;
  try {
    const parsed = schema.safeParse(copied);
    if (!parsed.success) throw new ToolOutputError("output_schema_mismatch");
    validated = parsed.data;
  } catch (error) {
    // A throwing output schema is a tool bug, reported like a mismatch.
    if (error instanceof ToolOutputError) throw error;
    throw new ToolOutputError("output_schema_mismatch");
  }
  // The schema may strip or transform, so what it returns is copied (and bounded) again.
  return deepFreeze(toBoundedJson(validated));
}

function toBoundedJson(value: unknown): JsonValue {
  const copy = snapshotJson(value, JSON_COPY_LIMITS);
  if (!copy.ok) {
    throw new ToolOutputError(copy.reason === "too_large" ? "output_too_large" : "output_not_json");
  }
  if (JSON.stringify(copy.value).length > MAX_TOOL_RESULT_CHARS) {
    throw new ToolOutputError("output_too_large");
  }
  return copy.value;
}
