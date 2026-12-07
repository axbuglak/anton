import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";

export const GET_TIME_TOOL_ID = "system.get_time";
const GET_TIME_TIMEOUT_MS = 2_000;
const MAX_TIMEZONE_LENGTH = 64;
const DEFAULT_TIMEZONE = "UTC";

function isKnownTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** "2026-12-07 14:03:09" in the zone, built from parts so the format does not depend on locale. */
function localTimeIn(timeZone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

/**
 * Current date and time. Read-only and free of side effects: the only input is the clock of the
 * tool context, so a test fixes the time by passing its own clock.
 */
export function createGetTimeTool(): DefinedTool {
  return defineTool({
    id: GET_TIME_TOOL_ID,
    description:
      "Current date and time. Pass an IANA timezone such as Europe/Berlin when you know the user's; the default is UTC.",
    input: z
      .object({
        timezone: z
          .string()
          .max(MAX_TIMEZONE_LENGTH)
          .refine(isKnownTimeZone, "Unknown IANA time zone")
          .optional()
          .describe("IANA timezone name, for example Europe/Berlin."),
      })
      .strict(),
    risk: "low",
    permissions: [],
    timeoutMs: GET_TIME_TIMEOUT_MS,
    keywords: ["time", "date", "clock", "now", "today", "timezone"],
    execute: (input, context) => {
      const now = context.clock.now();
      const timezone = input.timezone ?? DEFAULT_TIMEZONE;
      return Promise.resolve({
        utc: now.toISOString(),
        timezone,
        local: localTimeIn(timezone, now),
      });
    },
  });
}
