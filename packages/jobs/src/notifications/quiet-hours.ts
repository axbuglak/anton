import { NotificationError } from "@anton/domain";

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const CLOCK_TEXT = /^([01]\d|2[0-3]):([0-5]\d)$/;
const RANGE_TEXT = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/;
const DEFAULT_TIME_ZONE = "UTC";

/** A daily window in minutes after local midnight. It may wrap past midnight (22:00 to 07:00). */
export interface QuietHours {
  readonly startMinute: number;
  readonly endMinute: number;
  /** An IANA zone name such as `Europe/Berlin`. */
  readonly timeZone: string;
}

function minuteOf(text: string): number {
  const match = CLOCK_TEXT.exec(text);
  if (match === null) throw new NotificationError("invalid_quiet_hours");
  return Number(match[1]) * MINUTES_PER_HOUR + Number(match[2]);
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    // An unknown zone name: the fixed error never quotes it.
    throw new NotificationError("invalid_quiet_hours");
  }
}

/**
 * Parses `HH:MM-HH:MM` in a zone. Equal ends are refused, because "never" and "always" would
 * look the same. Throws `NotificationError("invalid_quiet_hours")`.
 */
export function parseQuietHours(range: string, timeZone: string = DEFAULT_TIME_ZONE): QuietHours {
  const match = RANGE_TEXT.exec(range.trim());
  if (match === null) throw new NotificationError("invalid_quiet_hours");
  const startMinute = minuteOf(match[1] ?? "");
  const endMinute = minuteOf(match[2] ?? "");
  if (startMinute === endMinute) throw new NotificationError("invalid_quiet_hours");
  formatterFor(timeZone);
  return { startMinute, endMinute, timeZone };
}

/** True when `at` falls inside the window, read in the window's own time zone. */
export function isQuietAt(at: Date, quiet: QuietHours | undefined): boolean {
  if (quiet === undefined) return false;
  const parts = formatterFor(quiet.timeZone).formatToParts(at);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  const now = (hour * MINUTES_PER_HOUR + minute) % MINUTES_PER_DAY;
  const { startMinute, endMinute } = quiet;
  return startMinute < endMinute
    ? now >= startMinute && now < endMinute
    : now >= startMinute || now < endMinute;
}
