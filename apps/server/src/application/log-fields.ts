import { EventBusError, RepositoryError } from "@anton/domain";
import { MemoryIndexError } from "@anton/memory";
import { ProviderError } from "@anton/model-providers";
import type { LogFields } from "../logging/logger.js";

/**
 * Log fields that identify a failure without quoting it. Error messages and causes can carry
 * prompt text or provider output, so only a code, a kind or the class name is ever logged.
 */
export function describeError(error: unknown): LogFields {
  if (error instanceof EventBusError || error instanceof RepositoryError) {
    return { errorCode: error.code };
  }
  if (error instanceof MemoryIndexError) {
    return { errorCode: error.code };
  }
  if (error instanceof ProviderError) {
    return { errorKind: error.kind };
  }
  return { errorName: error instanceof Error ? error.constructor.name : typeof error };
}
