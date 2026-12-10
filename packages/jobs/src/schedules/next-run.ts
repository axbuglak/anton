import { CronExpressionParser } from "cron-parser";
import {
  MAX_CRON_CHARS,
  MAX_INTERVAL_MINUTES,
  MAX_TIMEZONE_CHARS,
  MIN_INTERVAL_MINUTES,
  ScheduleError,
} from "./schedule.js";

const MS_PER_MINUTE = 60_000;
const CRON_FIELDS = 5;
const GAP_SAMPLES = 12;
/** Upper bound when walking slots after downtime. Beyond it the walk jumps to "now". */
export const MAX_SLOTS_WALKED = 100;

let parserCalls = 0;
/** Test seam: how many times a cron expression was parsed. Bounds the work of a tick. */
export function cronParseCount(): number {
  return parserCalls;
}

const CANONICAL_ZONES: ReadonlySet<string> = new Set([
  "UTC",
  ...Intl.supportedValuesOf("timeZone"),
]);

/**
 * Canonical IANA names only, case-sensitive. `Intl` alone also accepts "+05:00", "EST5EDT" and
 * "europe/berlin", whose DST behaviour or spelling differs between engines.
 */
export function isKnownTimeZone(name: string): boolean {
  return name.length > 0 && name.length <= MAX_TIMEZONE_CHARS && CANONICAL_ZONES.has(name);
}

/**
 * Parses exactly five cron fields. cron-parser (pinned, ADR-0053) does the calendar and DST
 * work, and also accepts six fields with seconds and `@` aliases: both are refused here, because
 * a per-second schedule would break the minimum interval.
 */
function parseCron(expression: string, timezone: string, from: Date) {
  const fields = expression.trim().split(/\s+/);
  if (expression.length > MAX_CRON_CHARS || fields.length !== CRON_FIELDS) {
    throw new ScheduleError("invalid_cron", "The cron expression is not valid");
  }
  if (!isKnownTimeZone(timezone)) {
    throw new ScheduleError("invalid_timezone", "The timezone is not a known IANA name");
  }
  parserCalls += 1;
  try {
    return CronExpressionParser.parse(fields.join(" "), { currentDate: from, tz: timezone });
  } catch {
    // The parser's message quotes the expression: it is dropped.
    throw new ScheduleError("invalid_cron", "The cron expression is not valid");
  }
}

/** The last cron slot at or before `at`, or undefined. One parse, however long the gap. */
export function latestCronSlotAtOrBefore(
  expression: string,
  timezone: string,
  at: Date,
): Date | undefined {
  const iterator = parseCron(expression, timezone, new Date(at.getTime() + 1));
  if (!iterator.hasPrev()) return undefined;
  return new Date(iterator.prev().getTime());
}

/** The first cron slot strictly after `after`, or undefined when the expression never matches. */
export function nextCronSlot(expression: string, timezone: string, after: Date): Date | undefined {
  const iterator = parseCron(expression, timezone, after);
  if (!iterator.hasNext()) return undefined;
  return new Date(iterator.next().getTime());
}

/** Throws unless consecutive slots are at least the minimum interval apart. */
export function assertCronNotTooFrequent(expression: string, timezone: string, from: Date): void {
  const iterator = parseCron(expression, timezone, from);
  let previous: number | undefined;
  for (let seen = 0; seen < GAP_SAMPLES && iterator.hasNext(); seen += 1) {
    const slot = iterator.next().getTime();
    if (previous !== undefined && slot - previous < MIN_INTERVAL_MINUTES * MS_PER_MINUTE) {
      throw new ScheduleError("interval_too_short", "The schedule fires too often");
    }
    previous = slot;
  }
}

export function parseIntervalMinutes(expression: string): number {
  const minutes = Number(expression);
  if (!Number.isInteger(minutes) || minutes > MAX_INTERVAL_MINUTES) {
    throw new ScheduleError("invalid_input", "The interval is not valid");
  }
  if (minutes < MIN_INTERVAL_MINUTES) {
    throw new ScheduleError("interval_too_short", "The schedule fires too often");
  }
  return minutes;
}

export interface SlotRef {
  readonly kind: "once" | "cron" | "interval";
  readonly expression: string;
  readonly timezone: string;
}

/** The slot after `slot`, or undefined when the schedule has no more (a one-off). */
export function slotAfter(ref: SlotRef, slot: Date): Date | undefined {
  switch (ref.kind) {
    case "once":
      return undefined;
    case "interval":
      return new Date(slot.getTime() + parseIntervalMinutes(ref.expression) * MS_PER_MINUTE);
    case "cron":
      return nextCronSlot(ref.expression, ref.timezone, slot);
  }
}

export interface DueSlots {
  /** The last slot at or before `now`: the one a due tick acts on. */
  readonly latestDue: Date;
  /** The first slot after `now`, or undefined when the schedule is finished. */
  readonly next: Date | undefined;
  /** Slots at or before `now` passed over, exact up to the walk bound, then a lower bound. */
  readonly dueCount: number;
}

/**
 * Walks from the planned slot to `now`. After a long downtime the walk is capped and the
 * schedule jumps to the first slot after `now`: the cap bounds the work, not the correctness
 * of the slot that fires.
 */
export function dueSlots(ref: SlotRef, planned: Date, now: Date): DueSlots {
  if (ref.kind === "interval") {
    const step = parseIntervalMinutes(ref.expression) * MS_PER_MINUTE;
    const steps = Math.floor((now.getTime() - planned.getTime()) / step);
    return {
      latestDue: new Date(planned.getTime() + steps * step),
      next: new Date(planned.getTime() + (steps + 1) * step),
      dueCount: steps + 1,
    };
  }
  let latest = planned;
  let next = slotAfter(ref, planned);
  let count = 1;
  while (next !== undefined && next.getTime() <= now.getTime() && count < MAX_SLOTS_WALKED) {
    latest = next;
    next = slotAfter(ref, next);
    count += 1;
  }
  if (next !== undefined && next.getTime() <= now.getTime()) {
    // A long gap: jump to the latest slot directly instead of walking every missed one.
    const jumped =
      ref.kind === "cron" ? latestCronSlotAtOrBefore(ref.expression, ref.timezone, now) : undefined;
    if (jumped !== undefined && jumped.getTime() > latest.getTime()) latest = jumped;
    next = slotAfter(ref, now);
  }
  return { latestDue: latest, next, dueCount: count };
}
