import type { SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator } from "@anton/domain";
import {
  DEFAULT_BACKOFF,
  createJobHandlerRegistry,
  createEventDispatcher,
  createJobWorker,
  createSqliteJobQueue,
  createEffectGuard,
  createReminderHandler,
  createScheduleDeadLetterHook,
  createScheduler,
  NOOP_REMINDER_NOTIFIER,
  type ReminderNotifier,
  type ScheduleService,
  type ScheduleStore,
  type EventDefinition,
  type EventDispatcher,
  type JobDeadLetterNotice,
  type JobHandlerRegistry,
  type JobQueue,
  type JobToolCaller,
  type JobWorker,
} from "@anton/jobs";
import type { Logger } from "./logging/logger.js";

const WORKER_ID = "main";

/**
 * Until a later PRD connects the real tool pipeline, a job that asks for a tool is refused. It
 * never gets a side door around policy and approvals (ADR-0050).
 */
const DENY_ALL_TOOLS: JobToolCaller = {
  call: () => Promise.resolve({ status: "denied", reasonCode: "job_tools_not_wired" }),
};

export interface JobsStack {
  readonly queue: JobQueue;
  /** Later PRDs register their job types here, before or after start. */
  readonly handlers: JobHandlerRegistry;
  /** Application reactions; slow work is only queued (ADR-0052). Not the run SSE bus. */
  readonly events: EventDispatcher;
  /** The worker's liveness mark for readiness (P10-03). In memory only. */
  readonly worker: Pick<JobWorker, "lastAliveAtMs" | "aliveIntervalMs">;
  stop(): Promise<void>;
}

/**
 * Builds the durable queue and the in-process worker. Boot recovery runs first and ignores
 * leases, because no worker of this process exists yet, so every running row is orphaned and is
 * requeued only when it is replay safe. Logs ids, statuses and closed codes, never a payload.
 */
export function wireJobs(parts: {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly tools?: JobToolCaller;
  /** Told when a job is dead-lettered (P7-05): ids and the job type only. Never throws out. */
  readonly onDeadLetter?: (notice: JobDeadLetterNotice) => void;
  /** Event types later PRDs declare. Empty until then. */
  readonly eventDefinitions?: readonly EventDefinition[];
  /**
   * Schedules (ADR-0053). Without it no scheduler runs and no reminder handler exists. The
   * notifier is the port P7-05 implements; the default does nothing.
   */
  readonly schedules?: {
    readonly store: ScheduleStore;
    readonly service: ScheduleService;
    readonly notifier?: ReminderNotifier;
    readonly tickIntervalMs?: number;
  };
}): JobsStack {
  const { logger } = parts;
  // The queue exists before the schedule hook (which needs the queue), so the port calls a binding set below.
  // eslint-disable-next-line prefer-const -- read by the queue callback below before it is assigned
  let pauseScheduleOnDeadLetters: ((notice: JobDeadLetterNotice) => void) | undefined;
  // The dead-letter port covers every way a job ends failed. The log line stays (a notification
  // can be rate limited); the schedule pause and the notification are independent of each other.
  const queue = createSqliteJobQueue(parts.database, {
    clock: parts.clock,
    ids: parts.ids,
    onDeadLetter: (notice) => {
      logger.warn(
        { jobId: notice.jobId, type: notice.type, attempts: notice.attempts },
        "job dead-lettered",
      );
      try {
        pauseScheduleOnDeadLetters?.(notice);
      } catch {
        logger.error({ code: "schedule_pause_failed" }, "job queue error");
      }
      try {
        parts.onDeadLetter?.(notice);
      } catch {
        logger.error({ code: "dead_letter_notify_failed" }, "job queue error");
      }
    },
    onError: (code) => {
      logger.error({ code }, "job queue error");
    },
  });
  const handlers = createJobHandlerRegistry();
  const recovery = queue.recoverExpired({ ignoreLease: true });
  logger.info(
    {
      requeued: recovery.requeued.length,
      failed: recovery.failed.length,
      cancelled: recovery.cancelled.length,
    },
    "jobs recovered",
  );
  const schedules = parts.schedules;
  pauseScheduleOnDeadLetters =
    schedules === undefined
      ? undefined
      : createScheduleDeadLetterHook({
          queue,
          service: schedules.service,
          onPaused: (scheduleId) => {
            logger.warn({ scheduleId }, "schedule paused after repeated dead letters");
          },
        });
  const worker = createJobWorker({
    queue,
    handlers,
    tools: parts.tools ?? DENY_ALL_TOOLS,
    workerId: WORKER_ID,
    backoff: DEFAULT_BACKOFF,
    onEvent: (event) => {
      logger.info({ ...event }, "job event");
    },
    onError: (code) => {
      logger.error({ code }, "job worker error");
    },
  });
  const events = createEventDispatcher({
    database: parts.database,
    queue,
    clock: parts.clock,
    definitions: parts.eventDefinitions ?? [],
    onHandlerError: (failure) => {
      logger.error({ ...failure }, "event handler failed");
    },
  });
  let scheduler: ReturnType<typeof createScheduler> | undefined;
  if (schedules !== undefined) {
    handlers.register(
      createReminderHandler({
        store: schedules.store,
        service: schedules.service,
        notifier: schedules.notifier ?? NOOP_REMINDER_NOTIFIER,
        guard: createEffectGuard(parts.database, { clock: parts.clock }),
      }),
    );
    scheduler = createScheduler({
      store: schedules.store,
      queue,
      clock: parts.clock,
      ...(schedules.tickIntervalMs === undefined
        ? {}
        : { tickIntervalMs: schedules.tickIntervalMs }),
      onError: (code) => {
        logger.error({ code }, "scheduler error");
      },
    });
  }
  worker.start();
  // After the worker, so a slot that is already due is picked up on the first poll.
  scheduler?.start();
  return {
    queue,
    handlers,
    events,
    worker,
    stop: async () => {
      scheduler?.stop();
      await worker.stop();
    },
  };
}
