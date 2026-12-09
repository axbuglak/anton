import { ApiError } from "@anton/api-client";
import { describeError } from "../chat/error-messages.js";

export interface MemoryErrorInfo {
  readonly message: string;
  /** The server has no vault configured (memory_disabled). Not a failure to retry. */
  readonly disabled: boolean;
  /** The item is gone or changed under us: the caller reloads it. */
  readonly staleItem: boolean;
}

export const NO_VAULT_MESSAGE =
  "No vault is configured, so notes cannot be searched. Set OBSIDIAN_VAULT_PATH on the server and restart it.";
const INVALID_MEMORY_TEXT_MESSAGE =
  "That text is not valid. Use 3 to 1000 characters without control characters.";

const STALE_CODES: ReadonlySet<string> = new Set([
  "memory_record_not_found",
  "memory_invalid_transition",
]);

/** Fixed texts only. The memory screens add a few that the chat table words differently. */
export function describeMemoryError(error: unknown): MemoryErrorInfo {
  if (error instanceof ApiError) {
    if (error.code === "memory_disabled") {
      return { message: NO_VAULT_MESSAGE, disabled: true, staleItem: false };
    }
    if (error.code === "validation_failed" || error.code === "invalid_text") {
      return { message: INVALID_MEMORY_TEXT_MESSAGE, disabled: false, staleItem: false };
    }
    return {
      message: describeError(error).message,
      disabled: false,
      staleItem: STALE_CODES.has(error.code),
    };
  }
  return { message: describeError(error).message, disabled: false, staleItem: false };
}

export function isRecordGone(error: unknown): boolean {
  return error instanceof ApiError && error.code === "memory_record_not_found";
}
