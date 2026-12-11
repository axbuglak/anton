import type { AuditSink, Clock } from "@anton/domain";
import { ScheduleError } from "@anton/jobs";
import type { JobQueue, Schedule, ScheduleChangeHook, ScheduleService } from "@anton/jobs";
import {
  DEFAULT_TASK_LIST_LIMIT,
  jobListQuerySchema,
  jobParamsSchema,
  scheduleParamsSchema,
  taskActionRequestSchema,
} from "@anton/shared";
import type {
  JobActionResponse,
  JobDetailDto,
  JobList,
  ScheduleActionResponse,
  ScheduleList,
} from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import { actorOf } from "../auth/actor.js";
import { createWindowLimiter } from "../auth/lockout-limiter.js";
import type { LockoutCheck } from "../auth/lockout-limiter.js";
import { TaskRequestError } from "./task-errors.js";
import { toAttemptDto, toJobDto, toScheduleDto } from "./task-dtos.js";
import { parseBody, parseParams, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const TASKS_PATH = "/api/v1/jobs";
const SCHEDULES_PATH = "/api/v1/schedules";
const GET_ONLY = { exposeHeadRoute: false } as const;

/** A cancel, retry, pause or resume is a deliberate click: 30 a minute per session is far above real use. */
export const TASK_CHANGES_PER_MINUTE = 30;
const WINDOW_MS = 60_000;
const MAX_BUCKETS = 64;

export interface TaskApiDeps {
  readonly queue: JobQueue;
  readonly schedules: ScheduleService;
  /** Fail closed: a change and its audit row are one transaction (ADR-0041, ADR-0059). */
  readonly audit: AuditSink;
  /** Injectable for tests. */
  readonly clock?: Clock;
}

/**
 * Owns the jobs dashboard API (P7-09, ADR-0059): read lists and details as separate DTOs (no
 * payload, no message, no idempotency key), and four deliberate actions: cancel and retry a job,
 * pause and resume a schedule. There is NO route that creates or edits a job or a schedule:
 * creation stays the approval-gated `schedule.create` tool. The actor is the session's.
 */
export function registerTaskRoutes(app: FastifyInstance, deps: TaskApiDeps): void {
  const { queue, schedules, audit } = deps;
  const clock = deps.clock ?? { now: () => new Date() };
  const limiters = new Map<string, () => LockoutCheck>();

  app.addHook("preHandler", async (request, reply) => {
    const targets = request.url.startsWith(TASKS_PATH) || request.url.startsWith(SCHEDULES_PATH);
    if (request.method !== "POST" || !targets) return;
    const key = actorOf(request).sessionId ?? "local";
    let limiter = limiters.get(key);
    if (limiter === undefined) {
      if (limiters.size >= MAX_BUCKETS) {
        const oldest = limiters.keys().next().value;
        if (oldest !== undefined) limiters.delete(oldest);
      }
      limiter = createWindowLimiter({
        clock,
        maxRequests: TASK_CHANGES_PER_MINUTE,
        windowMs: WINDOW_MS,
      });
      limiters.set(key, limiter);
    }
    const check = limiter();
    if (check.allowed) return;
    void reply.header("retry-after", String(check.retryAfterSeconds));
    return sendErrorResponse(reply, request, 429, "too_many_requests", "Too many requests.");
  });

  app.get(TASKS_PATH, GET_ONLY, async (request, reply) => {
    const query = parseQuery(jobListQuerySchema, request.query);
    const page = queue.list({
      limit: query.limit ?? DEFAULT_TASK_LIST_LIMIT,
      ...(query.status === undefined ? {} : { statuses: query.status }),
      ...(query.type === undefined ? {} : { type: query.type }),
      ...(query.before === undefined ? {} : { beforeId: query.before }),
    });
    const items = page.items.map(toJobDto);
    const last = items.at(-1);
    const body: JobList = {
      items,
      hasMore: page.hasMore,
      nextBefore: page.hasMore && last !== undefined ? last.id : null,
    };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(`${TASKS_PATH}/:id`, GET_ONLY, async (request, reply) => {
    const { id } = parseParams(jobParamsSchema, request.params);
    const job = queue.get(id);
    if (job === undefined) throw new TaskRequestError("job_not_found");
    const body: JobDetailDto = {
      job: toJobDto(job),
      attempts: queue.listAttempts(id).map(toAttemptDto),
    };
    return reply.status(HTTP_OK).send(body);
  });

  app.post(`${TASKS_PATH}/:id/cancel`, async (request, reply) => {
    const { id } = parseParams(jobParamsSchema, request.params);
    parseBody(taskActionRequestSchema, request.body ?? {});
    const { actor } = actorOf(request);
    const outcome = queue.cancel(id, (change, job) => {
      audit.record({
        type: "job.cancelled",
        actor,
        resourceType: "job",
        resourceId: job.id,
        metadata: { outcome: change },
      });
    });
    if (outcome === "not_found") throw new TaskRequestError("job_not_found");
    // A job waiting for an approval keeps that approval open: it is decided on the approvals page.
    if (outcome === "awaiting_approval") throw new TaskRequestError("job_not_cancellable");
    if (outcome === "already_final") throw new TaskRequestError("job_already_final");
    const job = queue.get(id);
    if (job === undefined) throw new TaskRequestError("job_not_found");
    const body: JobActionResponse = { outcome, job: toJobDto(job) };
    return reply.status(HTTP_OK).send(body);
  });

  app.post(`${TASKS_PATH}/:id/retry`, async (request, reply) => {
    const { id } = parseParams(jobParamsSchema, request.params);
    parseBody(taskActionRequestSchema, request.body ?? {});
    const { actor } = actorOf(request);
    const outcome = queue.retryFailed(id, (job) => {
      audit.record({
        type: "job.retried",
        actor,
        resourceType: "job",
        resourceId: job.id,
        metadata: { errorCode: job.lastErrorCode ?? undefined },
      });
    });
    if (outcome === "not_found") throw new TaskRequestError("job_not_found");
    if (outcome === "not_failed") throw new TaskRequestError("job_not_failed");
    if (outcome === "not_retryable") throw new TaskRequestError("job_not_retryable");
    if (outcome === "limit_reached") throw new TaskRequestError("job_retry_limit");
    const job = queue.get(id);
    if (job === undefined) throw new TaskRequestError("job_not_found");
    const body: JobActionResponse = { outcome: "retried", job: toJobDto(job) };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(SCHEDULES_PATH, GET_ONLY, async (_request, reply) => {
    const body: ScheduleList = { items: schedules.list().map(toScheduleDto) };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(`${SCHEDULES_PATH}/:id`, GET_ONLY, async (request, reply) => {
    const { id } = parseParams(scheduleParamsSchema, request.params);
    const found = schedules.list().find((schedule) => schedule.id === id);
    if (found === undefined) throw new TaskRequestError("schedule_not_found");
    return reply.status(HTTP_OK).send(toScheduleDto(found));
  });

  for (const action of ["pause", "resume"] as const) {
    app.post(`${SCHEDULES_PATH}/:id/${action}`, async (request, reply) => {
      const { id } = parseParams(scheduleParamsSchema, request.params);
      parseBody(taskActionRequestSchema, request.body ?? {});
      const { actor } = actorOf(request);
      const change = { applied: false };
      try {
        const apply = (hook: ScheduleChangeHook): Schedule =>
          action === "pause" ? schedules.pause(id, hook) : schedules.resume(id, hook);
        const schedule = apply(({ schedule: after, previousPauseReason }) => {
          audit.record({
            type: action === "pause" ? "schedule.paused" : "schedule.resumed",
            actor,
            resourceType: "schedule",
            resourceId: after.id,
            metadata: {
              scheduleKind: after.kind,
              previousPauseReason:
                action === "resume" ? (previousPauseReason ?? undefined) : undefined,
            },
          });
          change.applied = true;
        });
        const body: ScheduleActionResponse = {
          outcome: change.applied ? (action === "pause" ? "paused" : "resumed") : "unchanged",
          schedule: toScheduleDto(schedule),
        };
        return await reply.status(HTTP_OK).send(body);
      } catch (error) {
        throw translateScheduleError(error);
      }
    });
  }
}

/** Maps the closed schedule codes. Anything else (an audit failure, storage) stays itself. */
function translateScheduleError(error: unknown): unknown {
  if (!(error instanceof ScheduleError)) return error;
  if (error.code === "not_found") return new TaskRequestError("schedule_not_found");
  if (error.code === "limit_reached") return new TaskRequestError("schedule_limit_reached");
  if (error.code === "nothing_to_resume") return new TaskRequestError("schedule_nothing_to_resume");
  return error;
}
