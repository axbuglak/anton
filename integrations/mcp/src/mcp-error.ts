export type McpErrorCode =
  | "config_invalid"
  | "env_missing"
  | "connect_failed"
  | "connect_timeout"
  | "call_timeout"
  | "connection_closed"
  | "server_not_connected"
  | "server_unknown"
  | "server_busy"
  | "stale_review"
  | "unknown_tool"
  | "server_config_disabled"
  | "circuit_open"
  | "protocol_error";

/**
 * Typed MCP failure. The message is written by this package and never echoes server output,
 * arguments or env values, so it is safe to log.
 */
export class McpError extends Error {
  readonly code: McpErrorCode;
  constructor(code: McpErrorCode, message: string) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}
