import { displayText } from "../memory/display-text.js";

// Integration names, tool names and MCP tool names come from the config file or from a third-party
// server. They go through `displayText` and then into a React text child: never HTML or Markdown.
export const INTEGRATION_DISPLAY_LIMITS = { name: 120, code: 60 } as const;

export function nameText(text: string): string {
  return displayText(text, INTEGRATION_DISPLAY_LIMITS.name);
}

export function codeText(text: string): string {
  return displayText(text, INTEGRATION_DISPLAY_LIMITS.code);
}

export const STATUS_TEXT = {
  ok: "Working",
  degraded: "Degraded",
  error: "Error",
  disabled: "Off",
  needs_review: "Needs your review",
  not_configured: "Not set up",
} as const;

export const SUSPICIOUS_TEXT: Readonly<Record<string, string>> = {
  override_instructions: "tries to override instructions",
  role_or_prompt_claim: "claims a role or system prompt",
  conceal_from_user: "asks to hide something from you",
  tool_chaining: "tries to make the model call other tools",
  data_exfiltration: "asks to send your data elsewhere",
  markup_injection: "contains markup that imitates Anton",
  hidden_characters: "contains hidden characters",
  oversized_text: "has an unusually long description",
};

export function suspiciousText(code: string): string {
  return SUSPICIOUS_TEXT[code] ?? codeText(code);
}

export const STALE_NOTE =
  "The tool list changed since you looked at it. Nothing was changed: review it again.";
export const RETRY_NOTE = "That did not work. Nothing was changed: try again.";
export const CONFIG_OFF_NOTE =
  "The configuration file leaves this integration off, so it cannot be turned on here.";
export const REFRESH_NOTE =
  "Could not refresh the list. What you see may be out of date: reload to check.";
export const SUCCESS_NOTE = "Done. The list is up to date.";
export const DETAIL_FAILED_NOTE = "The details of this integration could not be loaded.";

/** The start and the end of a long name, so a long prefix cannot hide what differs at the tail. */
export function nameTailText(text: string): string {
  const shown = displayText(text, 400);
  const LIMIT = 48;
  const chars = Array.from(shown);
  if (chars.length <= LIMIT) return shown;
  return `${chars.slice(0, 20).join("")}…${chars.slice(-24).join("")}`;
}
