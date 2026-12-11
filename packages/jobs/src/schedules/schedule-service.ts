import type { Clock } from "@anton/domain";
import {
  isKnownTimeZone,
  assertCronNotTooFrequent,
  nextCronSlot,
  parseIntervalMinutes,
} from "./next-run.js";
import {
  DEFAULT_PAUSE_AFTER_DEAD_LETTERS,
  MAX_ACTIVE_SCHEDULES,
  MAX_RUN_AT_AHEAD_DAYS,
  ScheduleError,
  reminderMessageSchema,
  type CatchUpPolicy,
  type Schedule,
} from "./schedule.js";
import type { ScheduleStore } from "./schedule-store.js";

/** What a person asked for. The caller has already validated the shape. */
export type ScheduleRequest =
  | { readonly kind: "once"; readonly at: string }
  | { readonly kind: "cron"; readonly cron: string }
  | { readonly kind: "interval"; readonly everyMinutes: number };

export interface CreateScheduleInput {
  readonly when: ScheduleRequest;
  readonly message: string;
  readonly timezone: string;
  readonly catchUp: CatchUpPolicy;
  readonly createdByRunId?: string;
}

export type ScheduleChangeHook = (change: {
  readonly schedule: Schedule;
  /** The pause reason before the change (set for a resume). */
  readonly previousPauseReason: Schedule["pauseReason"];
}) => void;

export interface ScheduleService {
  /**
   * Stores an ACTIVE schedule. Callers reach it only through an approved tool call or a direct
   * user action: the service itself does not ask, so nothing else may hand it model output.
   */
  create(input: CreateScheduleInput): Schedule;
  list(): readonly Schedule[];
  /**
   * `onChanged` runs in the same transaction as the change, only when something changed (an
   * audit write that fails rolls it back). Pausing a paused schedule changes nothing.
   */
  pause(id: string, onChanged?: ScheduleChangeHook): Schedule;
  resume(id: string, onChanged?: ScheduleChangeHook): Schedule;
  delete(id: string): void;
  /** A reminder job finished. Clears the consecutive dead-letter count. */
  recordSuccess(id: string): void;
  /** A reminder job was dead-lettered. Pauses the schedule at the threshold. True when paused. */
  recordDeadLetter(id: string): boolean;
}

export interface ScheduleServiceOptions {
  readonly store: ScheduleStore;
  readonly clock: Clock;
  readonly maxActive?: number;
  readonly pauseAfterDeadLetters?: number;
}

export function createScheduleService(options: ScheduleServiceOptions): ScheduleService {
  const { store, clock } = options;
  const maxActive = options.maxActive ?? MAX_ACTIVE_SCHEDULES;
  const pauseAfter = options.pauseAfterDeadLetters ?? DEFAULT_PAUSE_AFTER_DEAD_LETTERS;
  const mustGet = (id: string): Schedule => {
    const found = store.get(id);
    if (found === undefined) throw new ScheduleError("not_found", "No such schedule");
    return found;
  };

  function firstRun(
    when: ScheduleRequest,
    timezone: string,
    now: Date,
  ): { expression: string; next: Date } {
    switch (when.kind) {
      case "once": {
        const at = new Date(when.at);
        if (Number.isNaN(at.getTime())) {
          throw new ScheduleError("invalid_input", "The time is not valid");
        }
        if (at.getTime() - now.getTime() > MAX_RUN_AT_AHEAD_DAYS * 86_400_000) {
          throw new ScheduleError("run_at_too_far", "The time is too far ahead");
        }
        if (at.getTime() <= now.getTime()) {
          throw new ScheduleError("run_at_in_past", "The time is already in the past");
        }
        return { expression: at.toISOString(), next: at };
      }
      case "interval": {
        const minutes = parseIntervalMinutes(String(when.everyMinutes));
        return { expression: String(minutes), next: new Date(now.getTime() + minutes * 60_000) };
      }
      case "cron": {
        const expression = when.cron.trim().split(/\s+/).join(" ");
        assertCronNotTooFrequent(expression, timezone, now);
        const next = nextCronSlot(expression, timezone, now);
        if (next === undefined)
          throw new ScheduleError("invalid_cron", "The cron expression never fires");
        return { expression, next };
      }
    }
  }

  return {
    create(input) {
      const message = reminderMessageSchema.safeParse(input.message);
      if (!message.success) throw new ScheduleError("invalid_input", "The message is not valid");
      if (!isKnownTimeZone(input.timezone)) {
        throw new ScheduleError("invalid_timezone", "The timezone is not a known IANA name");
      }
      const { expression, next } = firstRun(input.when, input.timezone, clock.now());
      const created = store.create(
        {
          kind: input.when.kind,
          expression,
          timezone: input.timezone,
          message: message.data,
          catchUp: input.catchUp,
          nextRunAt: next.toISOString(),
          createdByRunId: input.createdByRunId ?? null,
        },
        maxActive,
      );
      if (created === undefined) {
        throw new ScheduleError("limit_reached", "Too many schedules exist");
      }
      return created;
    },
    list: () => store.list(),
    pause(id, onChanged) {
      return store.transaction(() => {
        const current = mustGet(id);
        if (!current.enabled) return current;
        store.pause(id, "user");
        const paused = mustGet(id);
        onChanged?.({ schedule: paused, previousPauseReason: current.pauseReason });
        return paused;
      });
    },
    resume(id, onChanged) {
      return store.transaction(() => resumeInTransaction(id, onChanged));
    },
    delete(id) {
      if (!store.delete(id)) throw new ScheduleError("not_found", "No such schedule");
    },
    recordSuccess: (id) => {
      store.resetDeadLetters(id);
    },
    recordDeadLetter(id) {
      const count = store.recordDeadLetter(id);
      if (count === undefined || count < pauseAfter) return false;
      return store.pause(id, "dead_letters");
    },
  };

  function resumeInTransaction(id: string, onChanged: ScheduleChangeHook | undefined): Schedule {
    const current = mustGet(id);
    if (current.enabled) return current;
    if (store.list().filter((s) => s.enabled).length >= maxActive) {
      throw new ScheduleError("limit_reached", "Too many schedules exist");
    }
    const now = clock.now();
    // A one-off keeps its planned time (catch-up policy decides); a repeating schedule restarts
    // from now, so resuming never fires a burst of the slots missed while paused.
    let next: Date | undefined;
    if (current.kind === "once") {
      next = current.nextRunAt === null ? undefined : new Date(current.nextRunAt);
    } else if (current.kind === "interval") {
      next = new Date(now.getTime() + parseIntervalMinutes(current.expression) * 60_000);
    } else {
      next = nextCronSlot(current.expression, current.timezone, now);
    }
    if (next === undefined)
      throw new ScheduleError("nothing_to_resume", "The schedule is finished");
    store.resume(id, next.toISOString());
    const resumed = mustGet(id);
    onChanged?.({ schedule: resumed, previousPauseReason: current.pauseReason });
    return resumed;
  }
}
