import type { SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator } from "@anton/domain";
import {
  DEFAULT_BACKOFF,
  createJobHandlerRegistry,
  createEventDispatcher,
  createJobWorker,
  createSqliteJobQueue,
  type EventDefinition,
  type EventDispatcher,
  type JobHandlerRegistry,
  type JobQueue,
  type JobToolCaller,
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
  /** Event types later PRDs declare. Empty until then. */
  readonly eventDefinitions?: readonly EventDefinition[];
}): JobsStack {
  const { logger } = parts;
  // The dead-letter port covers every way a job ends failed. P7-05 replaces this log line.
  const queue = createSqliteJobQueue(parts.database, {
    clock: parts.clock,
    ids: parts.ids,
    onDeadLetter: (notice) => {
      logger.warn(
        { jobId: notice.jobId, type: notice.type, attempts: notice.attempts },
        "job dead-lettered",
      );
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
  worker.start();
  return { queue, handlers, events, stop: () => worker.stop() };
}
