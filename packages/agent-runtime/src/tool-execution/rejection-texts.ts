import type { PolicyOutcome, ToolRejectionReason } from "@anton/domain";
import type { ToolInputIssue } from "@anton/tool-registry";

/**
 * Everything the model reads about a call that did not succeed. The texts are fixed: they never
 * contain the tool name the model typed, its arguments, or an error message (ADR-0022).
 */
const MAX_ISSUE_LINES = 10;
const ROOT_PATH_LABEL = "(root)";
const MAX_ISSUE_PATH_CHARS = 80;
const MAX_ISSUE_MESSAGE_CHARS = 120;
// Printable ASCII letters, digits, space and `._-[]:,'()` only: no angle brackets, backticks or
// line breaks, so an issue can neither close the frame nor start a new instruction line.
const UNSAFE_ISSUE_CHARS = /[^A-Za-z0-9 ._\-[\]:,'()]/g;

const FIXED_REJECTION_TEXTS: Record<Exclude<ToolRejectionReason, "invalid_arguments">, string> = {
  unknown_tool: "Unknown tool. Use only the tools you were given.",
  disabled: "This tool is currently disabled.",
  permission_denied: "This tool is not permitted here.",
  policy_denied: "This action was denied by policy.",
  duplicate_call: "This tool call was already processed.",
};

/**
 * `require_approval` without an approval path (an executor built without an approval gate, or a
 * call that cannot be approved) is a hard stop: the call never ran. The text says so and tells the
 * model not to claim otherwise or retry.
 */
export const APPROVAL_NOT_AVAILABLE_TEXT =
  "This action needs the user's approval, which is not available yet. It was not run. Tell the user it could not be done and do not retry it.";

/** The user said no. The model must not retry or claim the action happened (P5-03). */
export const APPROVAL_DECLINED_TEXT =
  "The user declined this action. It was not run. Tell the user it was not done and do not retry it.";
/** Nobody decided in time. A new request is the user's call, not an automatic retry. */
export const APPROVAL_EXPIRED_TEXT =
  "The approval for this action expired before the user decided. It was not run. Tell the user it was not done and do not retry it unless they ask again.";

/** Every failure code gets this text: the code is for the audit row, not for the model. */
export const FAILED_TEXT = "The tool failed. No result is available.";
export const TIMED_OUT_TEXT =
  "The tool did not finish within its time limit. Its effects, if any, are unknown.";
export const CANCELLED_TEXT = "The tool call was cancelled. Its effects, if any, are unknown.";

export interface RejectionTextInput {
  readonly reason: ToolRejectionReason;
  /** The registry ID, known once the tool was resolved. */
  readonly toolId?: string;
  readonly issues?: readonly ToolInputIssue[];
  readonly policy?: PolicyOutcome;
  /** How the approval for a call that needed one ended. Only the resumed call has one. */
  readonly approval?: "declined" | "expired";
}

/**
 * Never throws. The issues come from the tool's own parser, which for a hand-built or MCP tool is
 * not our code, so each path and message is reduced to a safe charset and cut short.
 */
export function rejectionText(input: RejectionTextInput): string {
  if (input.reason === "policy_denied" && input.approval === "declined") {
    return APPROVAL_DECLINED_TEXT;
  }
  if (input.reason === "policy_denied" && input.approval === "expired") {
    return APPROVAL_EXPIRED_TEXT;
  }
  if (input.reason === "policy_denied" && input.policy?.decision === "require_approval") {
    return APPROVAL_NOT_AVAILABLE_TEXT;
  }
  if (input.reason !== "invalid_arguments") return FIXED_REJECTION_TEXTS[input.reason];
  const lines = safeIssueLines(input.issues);
  return [`Invalid arguments for \`${input.toolId ?? "unknown"}\`:`, ...lines].join("\n");
}

function safeIssueLines(issues: unknown): string[] {
  if (!Array.isArray(issues)) return [];
  const lines: string[] = [];
  for (const issue of issues as unknown[]) {
    if (lines.length >= MAX_ISSUE_LINES) break;
    const line = safeIssueLine(issue);
    if (line !== undefined) lines.push(line);
  }
  return lines;
}

function safeIssueLine(issue: unknown): string | undefined {
  try {
    if (typeof issue !== "object" || issue === null) return undefined;
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof path !== "string" || typeof message !== "string") return undefined;
    const safePath = sanitizeIssueText(path, MAX_ISSUE_PATH_CHARS);
    const safeMessage = sanitizeIssueText(message, MAX_ISSUE_MESSAGE_CHARS);
    if (safeMessage === "") return undefined;
    return `- ${safePath === "" ? ROOT_PATH_LABEL : safePath}: ${safeMessage}`;
  } catch {
    // A getter that throws cannot vouch for its issue: the issue is dropped.
    return undefined;
  }
}

function sanitizeIssueText(text: string, maxChars: number): string {
  return text.replace(UNSAFE_ISSUE_CHARS, "").slice(0, maxChars);
}
