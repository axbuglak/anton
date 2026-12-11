export type RepositoryErrorCode =
  | "conversation_not_found"
  | "message_not_found"
  | "invalid_cursor"
  | "invalid_page_limit"
  | "invalid_title"
  | "message_too_large"
  | "invalid_message"
  | "invalid_status"
  | "invalid_status_transition"
  | "role_changed"
  | "run_not_found"
  | "invalid_run"
  | "illegal_run_transition"
  | "run_already_active"
  | "tool_execution_not_found"
  | "invalid_tool_execution"
  | "duplicate_tool_execution"
  | "approval_not_found"
  | "notification_not_found"
  | "invalid_approval"
  | "duplicate_approval"
  | "invalid_mcp_pin"
  | "invalid_integration_setting"
  | "invalid_sync_cursor"
  | "corrupt_row";

// Errors get logged, and titles, message content and cursors are personal data.
// So the text is fixed per code and never built from caller or row content.
const FIXED_MESSAGES: Record<RepositoryErrorCode, string> = {
  conversation_not_found: "Conversation not found.",
  message_not_found: "Message not found.",
  invalid_cursor: "The page cursor is not valid.",
  invalid_page_limit: "The page limit must be an integer from 1 to 200.",
  invalid_title: "The conversation title must be 1 to 200 characters after trimming.",
  message_too_large: "The message is larger than the storage limit.",
  invalid_message: "The message cannot be stored.",
  invalid_status: "The message status is not a known status.",
  invalid_status_transition: "The message status change is not allowed.",
  role_changed: "A finalized message must keep its role.",
  run_not_found: "Run not found.",
  invalid_run: "The run change is not valid.",
  illegal_run_transition: "The run status change is not allowed.",
  run_already_active: "The conversation already has a run in progress.",
  tool_execution_not_found: "Tool execution not found.",
  invalid_tool_execution: "The tool execution record is not valid.",
  duplicate_tool_execution: "This tool call was already recorded.",
  approval_not_found: "Approval not found.",
  notification_not_found: "Notification not found.",
  invalid_approval: "The approval record is not valid.",
  duplicate_approval: "An open approval already covers this call.",
  invalid_mcp_pin: "The MCP server pin is not valid.",
  invalid_integration_setting: "The integration setting is not valid.",
  invalid_sync_cursor: "The sync cursor is not valid.",
  corrupt_row: "A stored row failed validation.",
};

// A prefixed id is the only caller-supplied text allowed into a message. The
// shape check keeps a hostile string (newlines, content) out of logs.
const SAFE_ID_PATTERN = /^[a-z]+_[A-Za-z0-9]{1,64}$/;
const UNKNOWN_ID = "unknown";

export function safeId(id: string | undefined): string | undefined {
  return id !== undefined && SAFE_ID_PATTERN.test(id) ? id : undefined;
}

/** Lost compare-and-set races are a result value, not an error. */
export class RepositoryError extends Error {
  readonly code: RepositoryErrorCode;

  constructor(code: RepositoryErrorCode, id?: string) {
    const safe = safeId(id);
    super(safe === undefined ? FIXED_MESSAGES[code] : `${FIXED_MESSAGES[code]} (${safe})`);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

/**
 * Deliberately carries no `cause`: a validation error would quote the row's
 * content. Only the row id and the column name identify the damage.
 */
export class CorruptRowError extends RepositoryError {
  readonly rowId: string;
  readonly column: string;

  constructor(rowId: string, column: string) {
    super("corrupt_row", rowId);
    this.rowId = safeId(rowId) ?? UNKNOWN_ID;
    this.column = column;
  }
}
