import { MAX_TOOL_ID_WIRE_LENGTH } from "@anton/tool-registry";

export const MCP_TOOL_ID_PREFIX = "mcp";
// A tool ID `mcp.<server>.<tool>` has two dots, and the provider adapter encodes each as `__`.
const DOT_COUNT = 2;
const MAX_ID_LENGTH = MAX_TOOL_ID_WIRE_LENGTH - DOT_COUNT;

/**
 * One tool ID segment: lowercase letters and digits joined by single underscores, starting with a
 * letter. Anything else in the source is folded to `_`, so two different names can share a
 * segment: callers must treat a repeated segment as a collision, never as the same tool.
 */
export function toolIdSegment(raw: string): string | undefined {
  const folded = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (folded === "") return undefined;
  return /^[0-9]/.test(folded) ? `t_${folded}` : folded;
}

/** `mcp.<server>.<tool>`, or undefined when a segment is empty or the wire length is exceeded. */
export function mcpToolId(serverId: string, rawToolName: string): string | undefined {
  const server = toolIdSegment(serverId);
  const tool = toolIdSegment(rawToolName);
  if (server === undefined || tool === undefined) return undefined;
  const id = `${MCP_TOOL_ID_PREFIX}.${server}.${tool}`;
  return id.length <= MAX_ID_LENGTH ? id : undefined;
}
