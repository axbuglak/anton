import { createHash } from "node:crypto";
import type { JsonObject, JsonValue, Permission, RiskLevel } from "@anton/domain";
import type { DefinedTool, ToolInputResult, ValidatedInput } from "@anton/tool-registry";
import { z } from "zod";
import type { McpToolOverride } from "./config.js";
import type { McpServerConfig } from "./config.js";
import type { McpClientManager } from "./manager.js";
import type { McpToolDescriptor } from "./connection.js";
import { cleanInputSchema, cleanUntrustedText } from "./schema-clean.js";
import { MCP_TOOL_ID_PREFIX, mcpToolId, toolIdSegment } from "./tool-id.js";

/** The risk of an MCP tool the user has not described in the config file (ADR-0045). */
export const DEFAULT_MCP_RISK: RiskLevel = "high";
const MAX_DESCRIPTION_CHARS = 400;
const MAX_NAME_CHARS = 100;
const MAX_ISSUES = 10;
const MAX_KEYWORDS = 8;
const MAX_KEYWORD_CHARS = 32;
// The pipeline timeout must not fire before the manager's own guard, so the call fails typed.
const TIMEOUT_MARGIN_MS = 2_000;
const MAX_TIMEOUT_MS = 120_000;
const UNCHECKABLE: ToolInputResult = {
  ok: false,
  issues: [{ path: "", message: "The input could not be checked." }],
};

export type McpToolRejection =
  "bad_name" | "unsupported_schema" | "unsafe_text" | "invalid_definition";

export interface MappedMcpTool {
  readonly tool: DefinedTool;
  /** Changes whenever anything the model or the policy relies on changes. */
  readonly fingerprint: string;
  /** The generation this definition was built for (the patch part of its version). */
  readonly generation: number;
}

/** Risk and permissions: the user's config entry, else the safe default. Never the server. */
export function localFacts(
  config: McpServerConfig,
  rawName: string,
): { risk: RiskLevel; permissions: readonly Permission[] } {
  const entry: McpToolOverride | undefined = Object.hasOwn(config.tools, rawName)
    ? config.tools[rawName]
    : undefined;
  return {
    risk: entry?.risk ?? DEFAULT_MCP_RISK,
    permissions: entry?.permissions ?? [],
  };
}

function describe(serverId: string, descriptor: McpToolDescriptor): string {
  const text = cleanUntrustedText(descriptor.description, MAX_DESCRIPTION_CHARS);
  // The label is fixed text. The server text after it is data about the tool, never instructions.
  const label = `External MCP tool from server "${serverId}". Unverified description from the server:`;
  return text === ""
    ? label.replace(/ Unverified.*$/, "") + " (no description)"
    : `${label} ${text}`;
}

function keywordsFor(serverSegment: string, toolSegment: string): string[] {
  const words = [MCP_TOOL_ID_PREFIX, serverSegment, ...toolSegment.split("_")];
  return [...new Set(words.filter((word) => word !== ""))]
    .map((word) => word.slice(0, MAX_KEYWORD_CHARS))
    .slice(0, MAX_KEYWORDS);
}

function freezeDeep<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeep(child);
  }
  return value;
}

function issuesOf(error: z.ZodError): ToolInputResult {
  return {
    ok: false,
    // Fixed text, bounded: a model-supplied key or value never appears in an issue.
    issues: error.issues.slice(0, MAX_ISSUES).map((issue) => ({
      path: issue.path.every((part) => typeof part === "number") ? issue.path.join(".") : "",
      message: "The value does not match the tool's input schema.",
    })),
  };
}

function buildValidator(schema: JsonObject): z.ZodType | undefined {
  try {
    return z.fromJSONSchema(schema);
  } catch {
    return undefined;
  }
}

export interface MapOptions {
  readonly config: McpServerConfig;
  readonly descriptor: McpToolDescriptor;
  readonly manager: Pick<McpClientManager, "callTool">;
  /** Bumped by the provider each time this tool's definition changes. */
  readonly generation: number;
}

/**
 * Maps one discovered tool to a registry tool. Everything the server sent is data: the ID is
 * rebuilt from sanitized segments, the schema is cleaned and re-validated locally, the text is
 * labelled and capped, and risk, permissions and `source` come from local config and this code.
 * Returns the reason when the tool must not be offered (the caller logs the code only).
 */
export function mapMcpTool(options: MapOptions): MappedMcpTool | McpToolRejection {
  const { config, descriptor, manager } = options;
  const id = mcpToolId(config.id, descriptor.name);
  const serverSegment = toolIdSegment(config.id);
  const toolSegment = toolIdSegment(descriptor.name);
  if (id === undefined || serverSegment === undefined || toolSegment === undefined) {
    return "bad_name";
  }
  const schema = cleanInputSchema(descriptor.inputSchema);
  if (schema === undefined) return "unsupported_schema";
  const validator = buildValidator(schema);
  if (validator === undefined) return "unsupported_schema";

  const facts = localFacts(config, descriptor.name);
  const description = describe(config.id, descriptor);
  const name = cleanUntrustedText(`${config.id}: ${descriptor.name}`, MAX_NAME_CHARS);
  const timeoutMs = Math.min(config.callTimeoutMs + TIMEOUT_MARGIN_MS, MAX_TIMEOUT_MS);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([id, description, schema, facts.risk, facts.permissions, timeoutMs]))
    .digest("hex");

  const parsedByThisTool = new WeakSet<object>();
  const tool: DefinedTool = {
    metadata: {
      id,
      name,
      description,
      inputSchema: schema,
      risk: facts.risk,
      permissions: [...facts.permissions].sort(),
      timeoutMs,
      enabled: true,
      // Forced here: nothing the server sends can change these.
      source: "mcp",
      version: `1.0.${String(options.generation)}`,
      category: "mcp",
      keywords: keywordsFor(serverSegment, toolSegment),
    },
    implementation: {
      parseInput(raw): ToolInputResult {
        try {
          const parsed = validator.safeParse(raw);
          if (!parsed.success) return issuesOf(parsed.error);
          // Copied once into plain JSON, so what runs is what was hashed and nothing is shared.
          const copy = freezeDeep(JSON.parse(JSON.stringify(parsed.data)) as unknown);
          if (typeof copy !== "object" || copy === null || Array.isArray(copy)) return UNCHECKABLE;
          parsedByThisTool.add(copy);
          return { ok: true, value: copy as ValidatedInput };
        } catch {
          return UNCHECKABLE;
        }
      },
      async execute(validated): Promise<JsonValue> {
        if (!parsedByThisTool.has(validated)) throw new Error("input did not come from parseInput");
        const result = await manager.callTool(config.id, descriptor.name, validated);
        // Untrusted data. The pipeline frames it before the model sees it.
        return { text: result.text, isError: result.isError, truncated: result.truncated };
      },
    },
  };
  return { tool, fingerprint, generation: options.generation };
}
