import type { AuditSink, Clock } from "@anton/domain";
import type { ScheduleService } from "@anton/jobs";
import type { FastifyInstance } from "fastify";
import { registerTaskRoutes } from "./api/task-routes.js";
import type { JobsStack } from "./wire-jobs.js";

/**
 * Registers the jobs dashboard routes (P7-09, ADR-0059). The queue exists only after the app was
 * built, so this runs between `wireJobs` and `listen`. The routes inherit the default-deny auth
 * hook and the CSRF check of the app.
 */
export function wireTasks(
  app: FastifyInstance,
  parts: {
    readonly jobs: Pick<JobsStack, "queue">;
    readonly schedules: ScheduleService;
    readonly audit: AuditSink;
    readonly clock: Clock;
  },
): void {
  registerTaskRoutes(app, {
    queue: parts.jobs.queue,
    schedules: parts.schedules,
    audit: parts.audit,
    clock: parts.clock,
  });
}
