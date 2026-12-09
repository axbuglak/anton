import { PERMISSIONS, POLICY_DECISIONS } from "@anton/domain";
import { z } from "zod";
import { parseFolderPath } from "./folder-path.js";

export const POLICY_CONFIG_VERSION = 1;
export const MAX_POLICY_FILE_BYTES = 64 * 1024;
const MAX_TOOL_ID_CHARS = 64;
const MAX_ENTRIES = 200;
// `JSON.parse` makes `__proto__` an own key, and a zod record drops it without an error. A rule
// the user wrote must never be silently ignored, so the raw text is checked for it first.
const DROPPED_KEYS = ["__proto__"] as const;
const MAX_FOLDERS_PER_TOOL = 10;
// Dotted lowercase segments like the registry's tool IDs. `__proto__` and friends cannot match.
const TOOL_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

const toolIdSchema = z.string().max(MAX_TOOL_ID_CHARS).regex(TOOL_ID_PATTERN);
const decisionSchema = z.enum(POLICY_DECISIONS);
const folderSchema = z
  .string()
  .refine((entry) => (parseFolderPath(entry)?.length ?? 0) > 0, { error: "invalid folder" });

/**
 * The user's policy file (ADR-0037). Every key is optional except `version`, and an unknown key
 * is an error, so a typo cannot silently leave a rule off. The model never sees or changes it.
 */
export const policyConfigSchema = z
  .strictObject({
    version: z.literal(POLICY_CONFIG_VERSION),
    /** What a medium-risk tool does when no override applies. */
    mediumRisk: decisionSchema.default("require_approval"),
    /** High-risk tools are blocked unless this is true, and then still need approval. */
    highRiskEnabled: z.boolean().default(false),
    /** Per permission: can only tighten (a tool holding it needs approval or is denied). */
    permissions: z
      .partialRecord(z.enum(PERMISSIONS), z.enum(["require_approval", "deny"]))
      .default({}),
    /** Per tool: replaces the risk default for low and medium tools, can only tighten a high one. */
    tools: z.record(toolIdSchema, decisionSchema).default({}),
    /** Per tool: limits it to these folders. Can only narrow what the server declares, never widen it. */
    folders: z.record(toolIdSchema, z.array(folderSchema).max(MAX_FOLDERS_PER_TOOL)).default({}),
  })
  .refine(
    (config) =>
      Object.keys(config.tools).length <= MAX_ENTRIES &&
      Object.keys(config.folders).length <= MAX_ENTRIES,
    { error: "too many entries" },
  );

export type PolicyConfig = z.output<typeof policyConfigSchema>;

/** Freezes every nested object and array, so no holder of a config can loosen it for others. */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const DEFAULT_POLICY_CONFIG: PolicyConfig = deepFreeze(
  policyConfigSchema.parse({ version: POLICY_CONFIG_VERSION }),
);

export type PolicyConfigErrorCode = "unreadable" | "too_large" | "invalid_json" | "invalid_config";

// Fixed text: the file content is never echoed, because a typo can sit next to a secret.
const CONFIG_ERROR_MESSAGES: Record<PolicyConfigErrorCode, string> = {
  unreadable: "The policy file could not be read.",
  too_large: "The policy file is larger than the allowed size.",
  invalid_json: "The policy file is not valid JSON.",
  invalid_config: "The policy file does not match the policy schema.",
};

/** The policy file cannot be trusted, so the server must not start (fail closed). */
export class PolicyConfigError extends Error {
  readonly code: PolicyConfigErrorCode;
  /** Paths of the offending keys, such as `tools.obsidian.create`. Never values. */
  readonly paths: readonly string[];

  constructor(code: PolicyConfigErrorCode, paths: readonly string[] = []) {
    super(CONFIG_ERROR_MESSAGES[code]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
    this.paths = paths;
  }
}

// Iterative, so a file of tens of thousands of nested brackets cannot overflow the stack.
function hasDroppedKey(root: unknown): boolean {
  const pending: unknown[] = [root];
  for (
    let value = pending.pop();
    pending.length > 0 || value !== undefined;
    value = pending.pop()
  ) {
    if (typeof value !== "object" || value === null) continue;
    if (DROPPED_KEYS.some((key) => Object.hasOwn(value, key))) return true;
    for (const child of Object.values(value) as unknown[]) pending.push(child);
  }
  return false;
}

// Only fixed schema names and array positions are printed. A key the user typed can be a secret
// or a very long string, so it never reaches a log or the terminal.
const SAFE_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "version",
  "mediumRisk",
  "highRiskEnabled",
  "permissions",
  "tools",
  "folders",
  ...PERMISSIONS,
]);
const MASKED_SEGMENT = "<key>";

function safePath(path: readonly PropertyKey[]): string {
  return path
    .map((segment) =>
      typeof segment === "number" || SAFE_PATH_SEGMENTS.has(String(segment))
        ? String(segment)
        : MASKED_SEGMENT,
    )
    .join(".");
}

/** Parses the text of a policy file. Throws `PolicyConfigError`. */
export function parsePolicyConfig(text: string): PolicyConfig {
  // Bytes, not UTF-16 units: the cap is on what the file occupies.
  if (Buffer.byteLength(text, "utf8") > MAX_POLICY_FILE_BYTES) {
    throw new PolicyConfigError("too_large");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Includes a RangeError from absurdly deep nesting.
    throw new PolicyConfigError("invalid_json");
  }
  if (hasDroppedKey(raw)) throw new PolicyConfigError("invalid_config", ["__proto__"]);
  const parsed = policyConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((issue) => safePath(issue.path));
    throw new PolicyConfigError("invalid_config", [...new Set(paths)].slice(0, 10));
  }
  return deepFreeze(parsed.data);
}
