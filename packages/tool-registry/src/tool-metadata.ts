import { PERMISSIONS, RISK_LEVELS } from "@anton/domain";
import type { JsonObject, Permission, RiskLevel } from "@anton/domain";
import { z } from "zod";
import { deepFreeze } from "./freeze.js";
import { snapshotInputSchema } from "./json-snapshot.js";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_KEYWORDS,
  MAX_KEYWORD_LENGTH,
  MAX_TIMEOUT_MS,
  MAX_TOOL_ID_WIRE_LENGTH,
} from "./limits.js";
import { hasForbiddenCharacter, isSafeVisibleText } from "./text-safety.js";
import { ToolRegistryError } from "./tool-errors.js";

export type ToolSource = "native" | "mcp";

/** Serializable description of a tool. The implementation is resolved separately. */
export interface ToolMetadata {
  readonly id: string;
  /** Display label for clients. Never sent to the model. Defaults to the ID. */
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly risk: RiskLevel;
  /** Sorted and unique. */
  readonly permissions: readonly Permission[];
  readonly timeoutMs: number;
  readonly enabled: boolean;
  readonly source: ToolSource;
  readonly version: string;
  /** One lowercase word. */
  readonly category?: string;
  /** Lowercase, sorted and unique. */
  readonly keywords: readonly string[];
}

const TOOL_ID_SEGMENT = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const CATEGORY_PATTERN = /^[a-z][a-z0-9]*$/;
const KEYWORD_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;
const DEFAULT_VERSION = "1.0.0";
const MAX_NAME_LENGTH = 100;
const FORBIDDEN_PERMISSION: Permission = "system.execute";

function isValidToolId(id: string): boolean {
  const segments = id.split(".");
  if (!segments.every((segment) => TOOL_ID_SEGMENT.test(segment))) return false;
  const wireLength = id.length + (segments.length - 1);
  return wireLength <= MAX_TOOL_ID_WIRE_LENGTH;
}

const descriptionSchema = z.string().min(1).max(MAX_DESCRIPTION_LENGTH).refine(isSafeVisibleText);

/**
 * Snapshots the schema ONCE and keeps the copy, so what is checked is exactly what is stored.
 * The original object is never read again.
 */
const inputSchemaSchema = z.unknown().transform((value, context): JsonObject => {
  const snapshot = snapshotInputSchema(value);
  if (snapshot !== undefined) return snapshot;
  context.issues.push({ code: "custom", message: "invalid", input: value });
  return z.NEVER;
});

const permissionSchema = z
  .enum(PERMISSIONS)
  .refine((permission) => permission !== FORBIDDEN_PERMISSION);

const keywordSchema = z
  .string()
  // Before trim(): trim would silently drop a trailing U+FEFF or U+2028 and hide it.
  .refine((keyword) => !hasForbiddenCharacter(keyword))
  .transform((keyword) => keyword.trim().toLowerCase())
  .pipe(z.string().min(1).max(MAX_KEYWORD_LENGTH).regex(KEYWORD_PATTERN));

const metadataSchema = z.strictObject({
  id: z.string().refine(isValidToolId),
  name: z.string().min(1).max(MAX_NAME_LENGTH).refine(isSafeVisibleText).optional(),
  description: descriptionSchema,
  inputSchema: inputSchemaSchema,
  risk: z.enum(RISK_LEVELS),
  permissions: z.array(permissionSchema).max(PERMISSIONS.length),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS),
  enabled: z.boolean(),
  source: z.enum(["native", "mcp"]),
  version: z.string().regex(VERSION_PATTERN).optional(),
  category: z.string().regex(CATEGORY_PATTERN).max(MAX_KEYWORD_LENGTH).optional(),
  keywords: z.array(keywordSchema).max(MAX_KEYWORDS).optional(),
});

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}

/**
 * Validates untrusted or hand-built metadata and returns a deep-frozen, normalized copy.
 * `name`, `version` and `keywords` may be omitted (defaults: the ID, "1.0.0", none).
 * Throws a ToolRegistryError with a fixed message that never echoes the input.
 */
export function validateToolMetadata(raw: unknown): ToolMetadata {
  try {
    return buildMetadata(raw);
  } catch (error) {
    if (error instanceof ToolRegistryError) throw error;
    // A hostile getter or proxy can throw anything. The original error may quote the input.
    throw new ToolRegistryError("invalid_tool_definition");
  }
}

function buildMetadata(raw: unknown): ToolMetadata {
  const parsed = metadataSchema.safeParse(raw);
  if (!parsed.success) throw new ToolRegistryError("invalid_tool_definition");
  const input = parsed.data;
  const keywords = sortedUnique(input.keywords ?? []);
  const metadata: ToolMetadata = {
    id: input.id,
    name: input.name ?? input.id,
    description: input.description,
    // Already a private snapshot (see inputSchemaSchema), so freezing never touches the caller's object.
    inputSchema: input.inputSchema,
    risk: input.risk,
    permissions: sortedUnique(input.permissions),
    timeoutMs: input.timeoutMs,
    enabled: input.enabled,
    source: input.source,
    version: input.version ?? DEFAULT_VERSION,
    keywords,
    ...(input.category === undefined ? {} : { category: input.category }),
  };
  return deepFreeze(metadata);
}
