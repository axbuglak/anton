import type { Logger } from "../logging/logger.js";
import { describeError } from "../application/log-fields.js";
import { createIntervalScheduler, type IntervalScheduler } from "./interval-scheduler.js";
import { MAX_SSE_CONNECTIONS } from "./sse-constants.js";
import {
  createSseConnectionRegistry,
  type SseConnectionRegistry,
} from "./sse-connection-registry.js";

export interface SseServices {
  readonly registry: SseConnectionRegistry;
  readonly scheduleInterval: IntervalScheduler;
}

/** The SSE collaborators the composition root hands to the chat API. */
export function createSseServices(deps: { readonly logger: Logger }): SseServices {
  return {
    registry: createSseConnectionRegistry({
      maxConnections: MAX_SSE_CONNECTIONS,
      onError: (error) => {
        deps.logger.warn(describeError(error), "SSE connection close failed");
      },
    }),
    scheduleInterval: createIntervalScheduler(),
  };
}
