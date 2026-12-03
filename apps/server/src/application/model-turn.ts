import type { ModelTurn } from "@anton/agent-runtime";
import { EventBusError } from "@anton/domain";
import type { ModelProvider } from "@anton/model-providers";
import { safeRunError } from "@anton/shared";
import type { Logger } from "../logging/logger.js";
import { describeError } from "./log-fields.js";
import type { RunPublisher } from "./run-event-publisher.js";
import { consumeStream } from "./run-stream.js";

export interface ModelTurnDeps {
  readonly provider: ModelProvider;
  readonly runId: string;
  readonly publisher: RunPublisher;
  readonly logger: Logger;
}

/**
 * Adapter from the streaming provider call to the loop's `ModelTurn` port. A failure of the bus
 * (refused delta) is an application fault, not a provider one: it becomes an internal failure, so
 * the loop never sees a throw. The partial text stays in the result for persistence.
 */
export function createModelTurn(deps: ModelTurnDeps): ModelTurn {
  const { provider, runId, publisher, logger } = deps;
  return {
    run: async ({ request, signal, messageId }) => {
      const accumulator = { text: "" };
      try {
        return await consumeStream({
          provider,
          request,
          signal,
          requestId: runId,
          publisher,
          messageId,
          logger,
          accumulator,
        });
      } catch (error) {
        const reason = error instanceof EventBusError ? "bus refused an event" : "stream failed";
        logger.error({ runId, ...describeError(error) }, `model turn: ${reason}`);
        return {
          kind: "failed",
          text: accumulator.text,
          error: safeRunError("internal", false),
          // Text may have reached clients already, so the loop must not resend the request.
          producedOutput: true,
          usage: null,
        };
      }
    },
  };
}
