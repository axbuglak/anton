import type { CallEvent } from "@anton/model-providers";
import type { Logger } from "../logging/logger.js";

/**
 * Binds provider call events to a logger. Fields are picked one by one, so a future field on the
 * event (a URL, a header) cannot reach the logs by accident.
 */
export function createProviderCallLogger(logger: Logger): (event: CallEvent) => void {
  return (event) => {
    logger.info(
      {
        providerId: event.providerId,
        model: event.model,
        status: event.status,
        errorKind: event.errorKind,
        latencyMs: event.latencyMs,
        attempt: event.attempt,
      },
      "model call",
    );
  };
}
