import { RepositoryError, type RepositoryErrorCode } from "@anton/domain";
import type { ApiErrorCode } from "@anton/shared";
import { MemoryRecordError, type MemoryRecordErrorCode } from "@anton/domain";
import { MemoryIndexError } from "@anton/memory";
import { SendMessageError, type SendMessageErrorCode } from "../application/index.js";
import { ApprovalRequestError, type ApprovalRequestErrorCode } from "./approval-errors.js";
import {
  IntegrationRequestError,
  type IntegrationRequestErrorCode,
} from "../integrations/integration-errors.js";
import { TaskRequestError, type TaskRequestErrorCode } from "./task-errors.js";
import { RequestValidationError, type ValidationField } from "./validation.js";

const VALIDATION_FAILED_MESSAGE = "The request is not valid.";

export interface ApiErrorMapping {
  readonly status: 400 | 404 | 409 | 503 | 500;
  readonly code: ApiErrorCode;
  /** Fixed text. Thrown messages are never forwarded: they could quote user content. */
  readonly message: string;
}

export interface ResolvedApiError {
  readonly status: ApiErrorMapping["status"];
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly fields?: readonly ValidationField[];
  readonly logLevel: "warn" | "error";
}

const INTERNAL_ERROR_MAPPING: ApiErrorMapping = {
  status: 500,
  code: "internal_error",
  message: "Internal server error",
};

export const SEND_MESSAGE_ERROR_MAPPING: Record<SendMessageErrorCode, ApiErrorMapping> = {
  invalid_text: { status: 400, code: "invalid_text", message: "The message text is not valid." },
  conversation_not_found: {
    status: 404,
    code: "conversation_not_found",
    message: "Conversation not found.",
  },
  conversation_archived: {
    status: 409,
    code: "conversation_archived",
    message: "The conversation is archived.",
  },
  conversation_busy: {
    status: 409,
    code: "conversation_busy",
    message: "The conversation already has a run in progress.",
  },
  capacity_exceeded: {
    status: 503,
    code: "capacity_exceeded",
    message: "Too many runs are in progress.",
  },
  shutting_down: { status: 503, code: "shutting_down", message: "The server is shutting down." },
};

export const REPOSITORY_ERROR_MAPPING: Record<RepositoryErrorCode, ApiErrorMapping> = {
  conversation_not_found: {
    status: 404,
    code: "conversation_not_found",
    message: "Conversation not found.",
  },
  message_not_found: { status: 404, code: "message_not_found", message: "Message not found." },
  invalid_cursor: { status: 400, code: "invalid_cursor", message: "The page cursor is not valid." },
  invalid_page_limit: {
    status: 400,
    code: "invalid_page_limit",
    message: "The page limit must be an integer from 1 to 200.",
  },
  invalid_title: {
    status: 400,
    code: "invalid_title",
    message: "The conversation title must be 1 to 200 characters after trimming.",
  },
  message_too_large: INTERNAL_ERROR_MAPPING,
  invalid_message: INTERNAL_ERROR_MAPPING,
  invalid_status: INTERNAL_ERROR_MAPPING,
  invalid_status_transition: INTERNAL_ERROR_MAPPING,
  role_changed: INTERNAL_ERROR_MAPPING,
  run_not_found: { status: 404, code: "run_not_found", message: "Run not found." },
  invalid_run: INTERNAL_ERROR_MAPPING,
  tool_execution_not_found: INTERNAL_ERROR_MAPPING,
  invalid_tool_execution: INTERNAL_ERROR_MAPPING,
  duplicate_tool_execution: INTERNAL_ERROR_MAPPING,
  approval_not_found: { status: 404, code: "not_found", message: "Approval not found." },
  notification_not_found: { status: 404, code: "not_found", message: "Notification not found." },
  invalid_approval: INTERNAL_ERROR_MAPPING,
  duplicate_approval: INTERNAL_ERROR_MAPPING,
  invalid_mcp_pin: INTERNAL_ERROR_MAPPING,
  invalid_integration_setting: INTERNAL_ERROR_MAPPING,
  invalid_sync_cursor: INTERNAL_ERROR_MAPPING,
  illegal_run_transition: INTERNAL_ERROR_MAPPING,
  run_already_active: {
    status: 409,
    code: "conversation_busy",
    message: "The conversation already has a run in progress.",
  },
  corrupt_row: INTERNAL_ERROR_MAPPING,
};

export const MEMORY_RECORD_ERROR_MAPPING: Record<MemoryRecordErrorCode, ApiErrorMapping> = {
  memory_not_found: {
    status: 404,
    code: "memory_record_not_found",
    message: "Memory not found.",
  },
  invalid_memory: {
    status: 400,
    code: "validation_failed",
    message: "The memory text or fields are not valid.",
  },
  content_refused: {
    status: 400,
    code: "memory_content_refused",
    message: "The memory text looks like a secret and cannot be stored.",
  },
  duplicate_memory: {
    status: 409,
    code: "memory_duplicate",
    message: "An identical memory already exists.",
  },
  invalid_transition: {
    status: 409,
    code: "memory_invalid_transition",
    message: "The review status change is not allowed.",
  },
};

export const APPROVAL_REQUEST_ERROR_MAPPING: Record<ApprovalRequestErrorCode, ApiErrorMapping> = {
  stale: {
    status: 409,
    code: "approval_stale",
    message: "This approval can no longer be decided.",
  },
  expired: { status: 409, code: "approval_expired", message: "This approval has expired." },
  not_reviewable: {
    status: 409,
    code: "approval_not_reviewable",
    message: "The full request cannot be shown, so it cannot be approved.",
  },
  hash_mismatch: {
    status: 409,
    code: "approval_hash_mismatch",
    message: "The approval does not match what was shown.",
  },
};

export const INTEGRATION_REQUEST_ERROR_MAPPING: Record<
  IntegrationRequestErrorCode,
  ApiErrorMapping
> = {
  not_found: { status: 404, code: "not_found", message: "Integration not found." },
  stale_review: {
    status: 409,
    code: "integration_stale_review",
    message: "The tool list changed since it was reviewed.",
  },
  config_disabled: {
    status: 409,
    code: "integration_config_disabled",
    message: "The configuration file leaves this integration off.",
  },
};

export const TASK_REQUEST_ERROR_MAPPING: Record<TaskRequestErrorCode, ApiErrorMapping> = {
  job_not_found: { status: 404, code: "job_not_found", message: "Task not found." },
  job_not_failed: { status: 409, code: "job_not_failed", message: "The task has not failed." },
  job_not_retryable: {
    status: 409,
    code: "job_not_retryable",
    message: "The task cannot be retried from here.",
  },
  job_retry_limit: {
    status: 409,
    code: "job_retry_limit",
    message: "The task was retried too often.",
  },
  job_already_final: {
    status: 409,
    code: "job_already_final",
    message: "The task has already finished.",
  },
  job_not_cancellable: {
    status: 409,
    code: "job_not_cancellable",
    message: "The task waits for an approval.",
  },
  schedule_not_found: { status: 404, code: "schedule_not_found", message: "Schedule not found." },
  schedule_limit_reached: {
    status: 409,
    code: "schedule_limit_reached",
    message: "Too many schedules are active.",
  },
  schedule_nothing_to_resume: {
    status: 409,
    code: "schedule_nothing_to_resume",
    message: "The schedule has finished.",
  },
};

const MEMORY_UNAVAILABLE_MAPPING: ApiErrorMapping = {
  status: 503,
  code: "memory_unavailable",
  message: "The notes could not be indexed right now.",
};

const SERVER_ERROR_STATUS = 500;

function resolveFromMapping(mapping: ApiErrorMapping | undefined): ResolvedApiError | undefined {
  if (mapping === undefined) {
    return undefined;
  }
  // 503 (capacity, shutdown) is expected load, not a defect, so only a 500 logs at error.
  const logLevel = mapping.status === SERVER_ERROR_STATUS ? "error" : "warn";
  return { status: mapping.status, code: mapping.code, message: mapping.message, logLevel };
}

// Own-property lookup: a code that arrives at runtime must not resolve through the prototype
// chain (`constructor`, `__proto__`).
function lookup(
  table: Readonly<Record<string, ApiErrorMapping>>,
  code: unknown,
): ApiErrorMapping | undefined {
  if (typeof code !== "string" || !Object.hasOwn(table, code)) {
    return undefined;
  }
  return table[code];
}

/** Maps a known application error to a fixed response. Undefined means the generic handler decides. */
export function resolveApiError(error: unknown): ResolvedApiError | undefined {
  if (error instanceof RequestValidationError) {
    return {
      status: 400,
      code: "validation_failed",
      message: VALIDATION_FAILED_MESSAGE,
      fields: error.fields,
      logLevel: "warn",
    };
  }
  if (error instanceof SendMessageError) {
    return resolveFromMapping(lookup(SEND_MESSAGE_ERROR_MAPPING, error.code));
  }
  if (error instanceof ApprovalRequestError) {
    return resolveFromMapping(lookup(APPROVAL_REQUEST_ERROR_MAPPING, error.code));
  }
  if (error instanceof IntegrationRequestError) {
    return resolveFromMapping(lookup(INTEGRATION_REQUEST_ERROR_MAPPING, error.code));
  }
  if (error instanceof TaskRequestError) {
    return resolveFromMapping(lookup(TASK_REQUEST_ERROR_MAPPING, error.code));
  }
  if (error instanceof MemoryIndexError) {
    // Every run-level code (vault gone, too many notes, too deep) is "try again after fixing the vault".
    return resolveFromMapping(MEMORY_UNAVAILABLE_MAPPING);
  }
  if (error instanceof MemoryRecordError) {
    return resolveFromMapping(lookup(MEMORY_RECORD_ERROR_MAPPING, error.code));
  }
  if (error instanceof RepositoryError) {
    return resolveFromMapping(lookup(REPOSITORY_ERROR_MAPPING, error.code));
  }
  return undefined;
}
