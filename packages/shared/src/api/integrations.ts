import { z } from "zod";

// Integration management over HTTP (P6-04, ADR-0047). Nothing here carries a tool description,
// an argument, a path, an env value or a secret. The only server-supplied text is a raw MCP tool
// NAME (in the review view) and the sanitized display name of a registered MCP tool: untrusted
// display text, shown as plain text only. Descriptions never leave the server.

export const INTEGRATION_KINDS = [
  "native",
  "obsidian",
  "web_search",
  "home_assistant",
  "telegram",
  "mcp",
] as const;
export const INTEGRATION_STATUSES = [
  "ok",
  "degraded",
  "error",
  "disabled",
  "needs_review",
  "not_configured",
] as const;

const INTEGRATION_ID_PATTERN =
  /^(native|obsidian|web_search|home_assistant|telegram|mcp\.[a-z][a-z0-9_-]{0,31})$/;
const TOOL_ID_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const CODE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export const MAX_REVIEW_TOOLS = 200;
const MAX_TOOL_NAME_CHARS = 64;

export const integrationIdSchema = z.string().regex(INTEGRATION_ID_PATTERN);
export const integrationToolIdSchema = z.string().regex(TOOL_ID_PATTERN);
export const integrationHashSchema = z.string().regex(HASH_PATTERN);

export const integrationHealthSchema = z.strictObject({
  /** A closed state word of the source (`connected`, `reconnecting`, `running`, ...). */
  state: z.string().regex(CODE_PATTERN),
  /** A closed error code only (`connect_timeout`, ...): never a message. */
  lastErrorCode: z.string().regex(CODE_PATTERN).nullable(),
  circuit: z.enum(["closed", "open", "half_open"]).nullable(),
  inFlightCalls: z.number().int().min(0).nullable(),
  failedAttempts: z.number().int().min(0).nullable(),
});
export type IntegrationHealth = z.infer<typeof integrationHealthSchema>;

export const integrationToolSchema = z.strictObject({
  id: integrationToolIdSchema,
  /** The registry display name. For an MCP tool it is built from server text: plain text only. */
  name: z.string().max(120),
  /** The user's choice AND the integration being enabled. */
  enabled: z.boolean(),
  /** The user's own choice for this tool, whatever the integration says. */
  toolEnabled: z.boolean(),
  risk: z.enum(["low", "medium", "high"]),
  source: z.enum(["native", "mcp"]),
});
export type IntegrationTool = z.infer<typeof integrationToolSchema>;

export const integrationSchema = z.strictObject({
  id: integrationIdSchema,
  kind: z.enum(INTEGRATION_KINDS),
  /** A fixed label, or the config server id (plain). */
  displayName: z.string().max(80),
  /** Effective: the config allows it AND the user did not switch it off. */
  enabled: z.boolean(),
  /** The config file (or the build) allows it. When false the API cannot enable it. */
  configEnabled: z.boolean(),
  status: z.enum(INTEGRATION_STATUSES),
  health: integrationHealthSchema.nullable(),
  toolCount: z.number().int().min(0),
  enabledToolCount: z.number().int().min(0),
  /** MCP tools waiting for the user's review. */
  needsReviewCount: z.number().int().min(0),
});
export type IntegrationDto = z.infer<typeof integrationSchema>;

export const integrationListSchema = z.strictObject({ items: z.array(integrationSchema) });
export type IntegrationList = z.infer<typeof integrationListSchema>;

export const integrationReviewToolSchema = z.strictObject({
  /** The raw name the server uses: untrusted, plain text only. */
  name: z.string().max(MAX_TOOL_NAME_CHARS),
  /** What a decision must echo. */
  definitionHash: integrationHashSchema,
  status: z.enum(["approved", "needs_review", "rejected"]),
  /** Closed detector codes. A flagged tool must be decided by name. */
  suspiciousCodes: z.array(z.string().regex(CODE_PATTERN)).max(16),
});

export const integrationReviewSchema = z.strictObject({
  /** What a decision must echo. It changes when any tool name or definition changes. */
  toolListHash: integrationHashSchema,
  updatedAt: z.string(),
  tools: z.array(integrationReviewToolSchema).max(MAX_REVIEW_TOOLS),
});
export type IntegrationReview = z.infer<typeof integrationReviewSchema>;

export const integrationDetailSchema = integrationSchema.extend({
  tools: z.array(integrationToolSchema),
  /** Only for an MCP server that has a stored pin. */
  review: integrationReviewSchema.nullable(),
});
export type IntegrationDetail = z.infer<typeof integrationDetailSchema>;

export const integrationParamsSchema = z.strictObject({ id: integrationIdSchema });
export const integrationToolParamsSchema = z.strictObject({
  id: integrationIdSchema,
  toolId: integrationToolIdSchema,
});

/** No fields: the toggle is the route. */
export const integrationToggleRequestSchema = z.strictObject({});

/**
 * The answer to enabling or disabling an integration. `health` is additive and optional (P7-06):
 * after an enable it says how the start went (a closed code), so a failed start is not silent.
 */
export const integrationToggleResponseSchema = z.strictObject({
  ok: z.literal(true),
  health: z
    .strictObject({
      status: z.enum(["ok", "degraded", "error"]),
      errorCode: z.string().regex(CODE_PATTERN).nullable(),
    })
    .optional(),
});
export type IntegrationToggleResponse = z.infer<typeof integrationToggleResponseSchema>;

const pinToolEchoSchema = z.strictObject({
  name: z.string().min(1).max(MAX_TOOL_NAME_CHARS),
  definitionHash: integrationHashSchema,
});

/**
 * The reviewed hashes. `tools` names the tools the decision covers, each with the definition
 * hash the user saw (a flagged tool must be named). Without `tools`, only waiting tools that are
 * NOT flagged change.
 */
export const integrationPinDecisionRequestSchema = z.strictObject({
  toolListHash: integrationHashSchema,
  tools: z
    .array(pinToolEchoSchema)
    .max(MAX_REVIEW_TOOLS)
    // A repeated name could hide a stale hash behind a good one.
    .refine((tools) => new Set(tools.map((tool) => tool.name)).size === tools.length)
    .optional(),
});
export type IntegrationPinDecisionRequest = z.infer<typeof integrationPinDecisionRequestSchema>;

/** Withdrawing trust needs no hash: it only removes trust. */
export const integrationPinRevokeRequestSchema = z.strictObject({
  toolName: z.string().min(1).max(MAX_TOOL_NAME_CHARS),
});
export type IntegrationPinRevokeRequest = z.infer<typeof integrationPinRevokeRequestSchema>;

export const integrationPinResponseSchema = z.strictObject({
  outcome: z.literal("decided"),
  /** How many tools changed (0 when nothing was waiting). */
  changed: z.number().int().min(0),
});
export type IntegrationPinResponse = z.infer<typeof integrationPinResponseSchema>;
