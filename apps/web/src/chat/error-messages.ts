import {
  ApiError,
  InvalidArgumentError,
  NetworkError,
  StreamAbandonedError,
  StreamProtocolError,
  UnexpectedResponseError,
} from "@anton/api-client";
import { SAFE_RUN_ERROR_MESSAGES } from "@anton/shared";
import type { ApiErrorCode, RunError } from "@anton/shared";
import type { ChatError } from "./chat-types.js";

type ErrorText = Pick<ChatError, "message" | "retryable" | "reloadable">;

// `Record` over every ApiErrorCode: a new server code does not compile until it has a text.
// `retryable` means "the same request may work a little later", not "the user did something wrong".
const API_ERROR_TEXTS: Record<ApiErrorCode, ErrorText> = {
  // The server answers oversize text with this code (ADR-0016), never with `invalid_text`.
  validation_failed: {
    message: "The message is too long or not valid. Shorten or change it, then send it again.",
    retryable: false,
  },
  invalid_text: {
    message:
      "The message contains characters that are not allowed (invisible or control characters).",
    retryable: false,
  },
  conversation_not_found: { message: "This conversation no longer exists.", retryable: false },
  run_not_found: {
    message: "That answer is no longer available. Reload the conversation.",
    retryable: false,
    reloadable: true,
  },
  message_not_found: { message: "That message no longer exists.", retryable: false },
  conversation_archived: { message: "This conversation is archived.", retryable: false },
  // The hook attaches to the running answer instead of showing this as a failure.
  conversation_busy: { message: "An answer is already in progress.", retryable: false },
  capacity_exceeded: {
    message: "Anton is busy right now. Try again in a moment.",
    retryable: true,
  },
  shutting_down: { message: "Anton is restarting. Try again in a moment.", retryable: true },
  model_unavailable: { message: "The model service is not available right now.", retryable: true },
  integration_disabled: { message: "That integration is switched off.", retryable: false },
  memory_disabled: { message: "Notes search is not set up.", retryable: false },
  memory_unavailable: { message: "Notes search is not available right now.", retryable: true },
  memory_record_not_found: { message: "That memory no longer exists.", retryable: false },
  memory_invalid_transition: {
    message: "That memory cannot be changed that way. Reload the list.",
    retryable: false,
  },
  memory_duplicate: { message: "An identical memory already exists.", retryable: false },
  approval_stale: { message: "This approval can no longer be decided.", retryable: false },
  approval_expired: { message: "This approval has expired.", retryable: false },
  approval_not_reviewable: {
    message: "The full request could not be shown, so it cannot be approved. You can reject it.",
    retryable: false,
  },
  approval_hash_mismatch: {
    message: "The request changed since you looked at it. Reload and review it again.",
    retryable: false,
  },
  integration_stale_review: {
    message: "The tool list changed since you looked at it. Reload and review it again.",
    retryable: false,
  },
  integration_config_disabled: {
    message: "The configuration file leaves this integration off, so it cannot be turned on here.",
    retryable: false,
  },
  job_not_found: { message: "That task no longer exists.", retryable: false },
  job_not_failed: {
    message: "That task has not failed, so it cannot be retried.",
    retryable: false,
  },
  job_not_retryable: {
    message: "That task cannot be retried from here, because it may already have acted.",
    retryable: false,
  },
  job_retry_limit: { message: "That task was retried too often already.", retryable: false },
  job_already_final: { message: "That task has already finished.", retryable: false },
  job_not_cancellable: {
    message: "That task is waiting for your approval. Decide it on the approvals page.",
    retryable: false,
  },
  schedule_not_found: { message: "That schedule no longer exists.", retryable: false },
  schedule_limit_reached: {
    message: "Too many schedules are active. Pause another one first.",
    retryable: false,
  },
  schedule_nothing_to_resume: { message: "That schedule has finished.", retryable: false },
  memory_content_refused: {
    message: "That text looks like a password or key and cannot be stored.",
    retryable: false,
  },
  invalid_cursor: { message: "The history could not be loaded.", retryable: false },
  invalid_page_limit: { message: "The history could not be loaded.", retryable: false },
  invalid_title: { message: "That title is not valid.", retryable: false },
  bad_request: { message: "The request was not valid.", retryable: false },
  replay_gap: {
    message: "Part of the live answer was missed. Reload the conversation.",
    retryable: false,
    reloadable: true,
  },
  sse_capacity: {
    message: "Too many live connections are open. Reload the conversation in a moment.",
    retryable: true,
  },
  forbidden: { message: "This request is not allowed from here.", retryable: false },
  internal_error: { message: "Something went wrong on the server.", retryable: true },
  payload_too_large: { message: "The message is too large.", retryable: false },
  unsupported_media_type: { message: "The request was not valid.", retryable: false },
  not_found: { message: "The requested item was not found.", retryable: false },
  unauthorized: { message: "Sign-in is required.", retryable: false },
  method_not_allowed: { message: "The request was not valid.", retryable: false },
  too_many_requests: { message: "Too many requests. Try again in a moment.", retryable: true },
  uri_too_long: { message: "The request was not valid.", retryable: false },
  request_error: { message: "The request was not valid.", retryable: false },
  push_disabled: { message: "Push notifications are off on the server.", retryable: false },
  push_endpoint_refused: {
    message: "This browser's push service is not accepted by the server.",
    retryable: false,
  },
  push_endpoint_in_use: {
    message: "This device is already registered by another session.",
    retryable: false,
  },
  push_limit_reached: {
    message: "Too many devices are registered. Remove one first.",
    retryable: false,
  },
};

const NETWORK_ERROR: ChatError = {
  code: "network",
  message: "Anton could not be reached. Check your connection and try again.",
  retryable: true,
};

/** The live connection broke and could not be restored. Reloading shows what the server saved. */
export const CONNECTION_LOST_ERROR: ChatError = {
  code: "connection_lost",
  message: "The connection to the answer was lost. Reload the conversation to see what was saved.",
  // Not retryable: the message may already be answered, and sending it again would duplicate it.
  retryable: false,
  reloadable: true,
};

/** A send that found the conversation busy, then found the other answer already finished. */
export const BUSY_ENDED_ERROR: ChatError = {
  code: "conversation_busy",
  message: "The conversation was busy. Your message was not sent.",
  retryable: false,
};

const UNEXPECTED_RESPONSE_ERROR: ChatError = {
  code: "unknown",
  message: "The server sent an answer Anton could not read.",
  retryable: false,
};

const INVALID_ARGUMENT_ERROR: ChatError = {
  code: "unknown",
  message: "The message could not be sent.",
  retryable: false,
};

const UNKNOWN_ERROR: ChatError = {
  code: "unknown",
  message: "Something went wrong.",
  retryable: false,
};

/** Maps any thrown value to a fixed, user-readable error. Never echoes the error's own text. */
export function describeError(error: unknown): ChatError {
  if (error instanceof ApiError) {
    return { code: error.code, ...API_ERROR_TEXTS[error.code] };
  }
  if (error instanceof NetworkError) return NETWORK_ERROR;
  if (error instanceof StreamAbandonedError || error instanceof StreamProtocolError) {
    return CONNECTION_LOST_ERROR;
  }
  if (error instanceof UnexpectedResponseError) return UNEXPECTED_RESPONSE_ERROR;
  if (error instanceof InvalidArgumentError) return INVALID_ARGUMENT_ERROR;
  return UNKNOWN_ERROR;
}

/**
 * For a failure while following or reloading a run, where the message may already have been
 * accepted: never offer "Try again" (it could send the message twice), offer a reload instead.
 * A network failure here is a lost connection.
 */
export function describeReloadableError(error: unknown): ChatError {
  if (error instanceof NetworkError) return CONNECTION_LOST_ERROR;
  return { ...describeError(error), retryable: false, reloadable: true };
}

/**
 * The text comes from a fixed table keyed by code, never from `error.message`: the event
 * crossed the network, and its text must not reach the page even though the server writes it safely.
 */
export function describeRunError(error: RunError): ChatError {
  return {
    code: error.code,
    message: SAFE_RUN_ERROR_MESSAGES[error.code],
    retryable: error.retryable,
  };
}
