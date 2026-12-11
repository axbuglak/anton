export type TaskRequestErrorCode =
  | "job_not_found"
  | "job_not_failed"
  | "job_not_retryable"
  | "job_retry_limit"
  | "job_already_final"
  | "job_not_cancellable"
  | "schedule_not_found"
  | "schedule_limit_reached"
  | "schedule_nothing_to_resume";

/** A dashboard action that cannot apply. Fixed text: a thrown message is never forwarded (ADR-0016). */
export class TaskRequestError extends Error {
  readonly code: TaskRequestErrorCode;

  constructor(code: TaskRequestErrorCode) {
    super("The task request cannot be applied.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}
