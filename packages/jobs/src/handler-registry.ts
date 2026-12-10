import type { JsonValue } from "@anton/domain";
import type { z } from "zod";
import { JOB_ERROR_CODES, JobError, errorCodeSchema, jobTypeSchema, type Job } from "./job.js";

/**
 * How a job that acts on the world does it: through the same tool pipeline as a live call
 * (validate, policy, approval, execute, audit). The jobs package defines only this port; the
 * server implements it over the real pipeline in a later PRD. A job never gets a side-door.
 * `approvalId` is set when the call needs a human decision: the handler then returns
 * `awaiting_approval` and the worker pauses the job.
 */
export type JobToolResult =
  | { readonly status: "completed" }
  | { readonly status: "awaiting_approval"; readonly approvalId: string }
  | { readonly status: "denied"; readonly reasonCode: string }
  | { readonly status: "failed"; readonly errorCode: string };

export interface JobToolCaller {
  call(request: {
    readonly jobId: string;
    readonly toolId: string;
    readonly arguments: JsonValue;
  }): Promise<JobToolResult>;
}

export interface JobContext {
  readonly job: Job;
  /** Aborted on cancel, on a lost lease and on shutdown. Long handlers must watch it. */
  readonly signal: AbortSignal;
  readonly tools: JobToolCaller;
}

export type JobHandlerOutcome =
  | { readonly status: "done" }
  | { readonly status: "awaiting_approval"; readonly approvalId: string };

/** A failure that retrying cannot fix. Carries a closed code, never a message with content. */
export class JobPermanentError extends Error {
  readonly code: string;
  constructor(code: string) {
    super("Job failed permanently");
    // A bad code must not make the queue refuse the write and leave the job running.
    this.code = errorCodeSchema.safeParse(code).success ? code : JOB_ERROR_CODES.handlerFailed;
    this.name = "JobPermanentError";
  }
}

export interface JobHandler<P> {
  readonly type: string;
  /** The payload is validated against this before the handler sees it. */
  readonly payloadSchema: z.ZodType<P>;
  run(payload: P, context: JobContext): Promise<JobHandlerOutcome | undefined>;
}

/** What the worker holds: payload already validated, so the handler receives a typed value. */
export interface RegisteredHandler {
  readonly type: string;
  parse(
    payload: JsonValue,
  ):
    | { readonly ok: true; run: (context: JobContext) => ReturnType<JobHandler<unknown>["run"]> }
    | { readonly ok: false };
}

export interface JobHandlerRegistry {
  register<P>(handler: JobHandler<P>): void;
  get(type: string): RegisteredHandler | undefined;
  types(): readonly string[];
}

export function createJobHandlerRegistry(): JobHandlerRegistry {
  const handlers = new Map<string, RegisteredHandler>();
  return {
    register<P>(handler: JobHandler<P>): void {
      if (!jobTypeSchema.safeParse(handler.type).success) {
        throw new JobError("invalid_input", "Invalid job type");
      }
      if (handlers.has(handler.type)) {
        throw new JobError("invalid_input", "A handler for this job type already exists");
      }
      handlers.set(handler.type, {
        type: handler.type,
        parse(payload) {
          const parsed = handler.payloadSchema.safeParse(payload);
          if (!parsed.success) return { ok: false };
          return { ok: true, run: (context) => handler.run(parsed.data, context) };
        },
      });
    },
    get: (type) => handlers.get(type),
    types: () => [...handlers.keys()],
  };
}
