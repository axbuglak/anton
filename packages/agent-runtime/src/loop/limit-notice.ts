import type { AgentLimits, LimitKind } from "./limits.js";

/** The length the event contract accepts for one assistant message (`MAX_ASSISTANT_TEXT_LENGTH`). */
export const DEFAULT_MAX_TEXT_CHARS = 100_000;

const MS_PER_SECOND = 1000;
const NOTICE_SEPARATOR = "\n\n";
const NOTICE_SUFFIX = " What I have so far is above.";

/**
 * The closing text of a run that hit a limit. Built by the loop with no model call: fixed words
 * and the configured numbers only, so nothing the model or a tool produced can reach it.
 */
export function buildLimitNotice(kind: LimitKind, limits: AgentLimits): string {
  return `${limitSentence(kind, limits)}${NOTICE_SUFFIX}`;
}

function limitSentence(kind: LimitKind, limits: AgentLimits): string {
  switch (kind) {
    case "max_tool_rounds":
      return `I stopped because I reached the limit of ${String(limits.maxToolRounds)} tool rounds.`;
    case "max_tool_executions":
      return `I stopped because I reached the limit of ${String(limits.maxToolExecutions)} tool executions.`;
    case "max_wall_clock":
      return `I stopped because I reached the time limit of ${String(Math.round(limits.maxWallClockMs / MS_PER_SECOND))} seconds.`;
  }
}

/**
 * The model's last words followed by the notice. The words are cut (never the notice) so the
 * whole text stays within `maxChars`, and never in the middle of a surrogate pair.
 */
export function composeLimitText(roundText: string, notice: string, maxChars: number): string {
  if (roundText === "") return notice;
  const room = maxChars - notice.length - NOTICE_SEPARATOR.length;
  if (room <= 0) return notice;
  return `${cutAtCodePoint(roundText, room)}${NOTICE_SEPARATOR}${notice}`;
}

function cutAtCodePoint(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const lastUnit = text.charCodeAt(maxLength - 1);
  const splitsPair = lastUnit >= 0xd800 && lastUnit <= 0xdbff;
  return text.slice(0, splitsPair ? maxLength - 1 : maxLength);
}
