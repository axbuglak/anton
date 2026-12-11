import { RepositoryError } from "./repository-errors.js";

/**
 * What the user has decided about one tool of one MCP server (P6-03, ADR-0046). `approved` tools
 * may be offered to the model. `needs_review` (new, changed, or flagged) and `rejected` tools never
 * are. Only hashes, closed codes and tool names are kept: never a description, a schema, env values
 * or a secret.
 */
export const MCP_PIN_STATUSES = ["approved", "needs_review", "rejected"] as const;
export type McpPinStatus = (typeof MCP_PIN_STATUSES)[number];

/** Closed list of instruction-like patterns the detector can flag. Logged and shown as codes. */
export const MCP_SUSPICIOUS_CODES = [
  "override_instructions",
  "role_or_prompt_claim",
  "conceal_from_user",
  "tool_chaining",
  "data_exfiltration",
  "markup_injection",
  "hidden_characters",
  "oversized_text",
] as const;
export type McpSuspiciousCode = (typeof MCP_SUSPICIOUS_CODES)[number];

export const MAX_MCP_PIN_TOOLS = 200;
export const MAX_MCP_PIN_TOOL_NAME_LENGTH = 64;

export interface McpToolPin {
  /** The raw name the server uses. Untrusted text: shown as plain text only. */
  readonly name: string;
  /** SHA-256 of the name and the cleaned definition (description and input schema). */
  readonly definitionHash: string;
  readonly status: McpPinStatus;
  readonly suspiciousCodes: readonly McpSuspiciousCode[];
}

export interface McpServerPin {
  readonly serverId: string;
  /** SHA-256 of the command and arguments, or the URL. Never env values or secrets. */
  readonly identityHash: string;
  /** SHA-256 over every discovered tool name and definition hash (sorted). */
  readonly toolListHash: string;
  readonly updatedAt: string;
  readonly tools: readonly McpToolPin[];
}

/**
 * The persistence port for pins. Both operations are synchronous and atomic (`save` replaces the
 * server's whole pin or nothing), so a review decision and a re-discovery never interleave.
 */
export interface McpPinStore {
  /** Tools come back sorted by name (binary order), whatever the implementation. */
  get(serverId: string): McpServerPin | undefined;
  /**
   * Replaces the server's pin. With `guard`, the write happens only if the stored tool-list hash
   * still equals `expectedToolListHash` (compare-and-swap inside the same transaction); otherwise
   * nothing is written and `"stale"` is returned. Used by review decisions, so a decision made on
   * an old view never overwrites a newer discovery.
   */
  save(pin: McpServerPin, guard?: McpPinSaveGuard): "saved" | "stale";
  remove(serverId: string): void;
  /** Every server id that has a stored pin. */
  listServerIds(): string[];
}

export interface McpPinSaveGuard {
  readonly expectedToolListHash: string;
  /**
   * Runs inside the same write transaction, after the write. If it throws, the save is rolled back
   * and the error is rethrown. A review decision uses it to put its audit row in the same
   * transaction as the status change (ADR-0041, ADR-0047).
   */
  readonly inTransaction?: () => void;
}

const SERVER_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const HASH = /^[0-9a-f]{64}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]+$/;

function invalid(): never {
  throw new RepositoryError("invalid_mcp_pin");
}

function isIsoUtc(value: string): boolean {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

export function isMcpPinStatus(value: unknown): value is McpPinStatus {
  return MCP_PIN_STATUSES.includes(value as McpPinStatus);
}

export function isMcpSuspiciousCode(value: unknown): value is McpSuspiciousCode {
  return MCP_SUSPICIOUS_CODES.includes(value as McpSuspiciousCode);
}

export function assertValidMcpServerId(serverId: string): void {
  if (!SERVER_ID.test(serverId)) invalid();
}

/** Throws `RepositoryError("invalid_mcp_pin")` and never echoes a value. */
export function assertValidMcpServerPin(pin: McpServerPin): void {
  assertValidMcpServerId(pin.serverId);
  if (!HASH.test(pin.identityHash) || !HASH.test(pin.toolListHash)) invalid();
  if (!isIsoUtc(pin.updatedAt)) invalid();
  if (pin.tools.length > MAX_MCP_PIN_TOOLS) invalid();
  const seen = new Set<string>();
  for (const tool of pin.tools) {
    if (tool.name.length === 0 || tool.name.length > MAX_MCP_PIN_TOOL_NAME_LENGTH) invalid();
    if (!TOOL_NAME.test(tool.name) || seen.has(tool.name)) invalid();
    seen.add(tool.name);
    if (!HASH.test(tool.definitionHash) || !isMcpPinStatus(tool.status)) invalid();
    if (new Set(tool.suspiciousCodes).size !== tool.suspiciousCodes.length) invalid();
    if (!tool.suspiciousCodes.every(isMcpSuspiciousCode)) invalid();
  }
}
