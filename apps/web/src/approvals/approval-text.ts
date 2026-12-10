import { displayText } from "../memory/display-text.js";

// Everything shown on an approval card comes from the server and is derived from model output:
// it goes through `displayText` and then into a React text child. Never HTML, never Markdown.
export const APPROVAL_DISPLAY_LIMITS = { summary: 400, name: 120, hash: 64 } as const;
const MAX_LINE_CODE_POINTS = 8100;

export function summaryText(text: string): string {
  return displayText(text, APPROVAL_DISPLAY_LIMITS.summary);
}

export function toolNameText(text: string): string {
  return displayText(text, APPROVAL_DISPLAY_LIMITS.name);
}

/**
 * The arguments keep their line breaks and indentation (formatted JSON), but hidden and bidi
 * characters become a visible mark, line by line, so a reviewer sees what is really there.
 */
export function argumentsText(text: string): string {
  return text
    .split("\n")
    .map((line) => displayText(line, MAX_LINE_CODE_POINTS))
    .join("\n");
}

/** "9:59" style countdown, or null once the time has passed. */
export function formatCountdown(expiresAtIso: string, nowMs: number): string | null {
  const expires = Date.parse(expiresAtIso);
  if (Number.isNaN(expires)) return null;
  const remainingSeconds = Math.ceil((expires - nowMs) / 1000);
  if (remainingSeconds <= 0) return null;
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return `${String(minutes)}:${String(seconds).padStart(2, "0")}`;
}
