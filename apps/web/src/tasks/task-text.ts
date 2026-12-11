import type { ApiErrorCode, JobDto, ScheduleDto } from "@anton/shared";
import { displayText } from "../memory/display-text.js";

// Everything on the Tasks view is plain text. Error codes are CLOSED words from the server, shown
// through this fixed table (an unknown code gets the generic line, never the raw value). The
// reminder preview is untrusted data (a model may have written it): `displayText`, text child only.

export const JOB_ERROR_TEXT: Readonly<Record<string, string>> = {
  handler_error: "The task failed with an unexpected error.",
  handler_failed: "The task ran and reported a failure.",
  no_handler: "Nothing on this server knows how to run this task.",
  invalid_payload: "The task data was not valid.",
  lease_expired: "The server stopped while the task was running.",
  interrupted_not_replayed:
    "The server stopped while the task was running. It was not run again, because it may already have acted.",
  approval_rejected: "You rejected the approval this task was waiting for.",
  too_many_approval_pauses: "The task waited for approval too often and was stopped.",
};
const GENERIC_ERROR = "The task failed. The reason is in the server log.";

export function errorText(code: string | null): string {
  if (code === null) return GENERIC_ERROR;
  return Object.hasOwn(JOB_ERROR_TEXT, code)
    ? (JOB_ERROR_TEXT[code] ?? GENERIC_ERROR)
    : GENERIC_ERROR;
}

export const JOB_TYPE_TEXT: Readonly<Record<string, string>> = {
  "schedule.reminder": "Reminder",
  "push.deliver": "Push notification",
};

export function jobTypeText(type: string): string {
  return Object.hasOwn(JOB_TYPE_TEXT, type) ? (JOB_TYPE_TEXT[type] ?? type) : displayText(type, 64);
}

export const STATUS_TEXT: Readonly<Record<JobDto["status"], string>> = {
  queued: "Waiting to start",
  scheduled: "Scheduled",
  running: "Running",
  awaiting_approval: "Waiting for your approval",
  succeeded: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const PAUSE_TEXT: Readonly<Record<NonNullable<ScheduleDto["pauseReason"]>, string>> = {
  user: "Paused by you",
  dead_letters: "Paused after repeated failures",
};

export function previewText(preview: string): string {
  return displayText(preview, 90);
}

export function scheduleSummaryText(summary: string): string {
  return displayText(summary, 160);
}

export const ACTION_FAILED: Readonly<Partial<Record<ApiErrorCode, string>>> = {
  job_not_found: "That task no longer exists. The list was refreshed.",
  job_not_failed: "That task has not failed, so it cannot be retried.",
  job_not_retryable: "That task cannot be retried from here, because it may already have acted.",
  job_retry_limit: "That task was retried too often already.",
  job_already_final: "That task has already finished.",
  job_not_cancellable: "That task waits for your approval. Decide it on the approvals page.",
  schedule_not_found: "That schedule no longer exists. The list was refreshed.",
  schedule_limit_reached: "Too many schedules are active. Pause another one first.",
  schedule_nothing_to_resume: "That schedule has finished and cannot be resumed.",
  too_many_requests: "Too many changes in a minute. Try again shortly.",
};
export const GENERIC_ACTION_FAILED = "That did not work. Nothing was changed: try again.";
export const REFRESH_FAILED =
  "Could not refresh the list. What you see may be out of date: reload to check.";
export const LOAD_FAILED = "The tasks could not be loaded.";
export const DONE_NOTE = "Done. The list is up to date.";
export const MORE_NOTE = "More tasks exist than are listed here.";

export function formatTime(iso: string | null): string {
  if (iso === null) return "none";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "unknown time";
  return `${new Date(parsed).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
