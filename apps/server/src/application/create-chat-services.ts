import { createSqliteChatRepositories } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { ChatRepositories, Clock, EventBus, IdGenerator } from "@anton/domain";
import type { ModelProvider } from "@anton/model-providers";
import { createSystemClock } from "../clock/system-clock.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import type { InMemoryEventBus } from "../events/in-memory-event-bus.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import type { Logger } from "../logging/logger.js";
import type { ChatService } from "./chat-service.js";
import { describeError } from "./log-fields.js";
import { reconcileInterruptedRuns } from "./reconcile-interrupted-runs.js";
import { createChatService } from "./send-message.js";

export interface ChatServicesDeps {
  readonly database: SqliteDatabase;
  /** Undefined when no gateway is configured: the chat service is then not built. */
  readonly provider: ModelProvider | undefined;
  readonly logger: Logger;
  /** The configured model, recorded on every run. Omit it (null) when there is none, like the dev fake. */
  readonly modelId?: string | null;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
}

export interface ChatServices {
  /** Undefined without a provider, and the routes (P2-05) answer 503 then. */
  readonly chat: ChatService | undefined;
  readonly repositories: ChatRepositories;
  readonly bus: EventBus;
  /** Cancels active runs, then closes the bus. Safe to call more than once. */
  shutdown(): Promise<void>;
}

/**
 * Composes the chat repositories, the event bus and the send-message use case.
 *
 * It reconciles what a previous process left behind ONCE, here at creation: unfinished runs become
 * `interrupted` and `streaming` messages `failed`. Call it only at startup, before the server
 * listens and before any run exists (ADR-0013, ADR-0020).
 */
export function createChatServices(deps: ChatServicesDeps): ChatServices {
  const { database, provider, logger } = deps;
  const clock = deps.clock ?? createSystemClock();
  const ids = deps.ids ?? createIdGenerator();

  const repositories = createSqliteChatRepositories(database, { clock, ids });
  const bus = createInMemoryEventBus({
    clock,
    // Only a code or class name is logged: an error message can quote event text.
    onListenerError: (error, { runId, seq }) => {
      logger.warn({ ...describeError(error), runId, seq }, "Event listener failed");
    },
  });

  reconcileInterruptedRuns(repositories, logger);

  const chat =
    provider === undefined
      ? undefined
      : createChatService({
          provider,
          repositories,
          bus,
          clock,
          ids,
          logger,
          ...(deps.modelId === undefined ? {} : { modelId: deps.modelId }),
        });

  return {
    chat,
    repositories,
    bus,
    shutdown: () => shutdownChatServices(chat, bus),
  };
}

/**
 * The runs end first, so their terminal events still reach the bus. The bus closes even when
 * the chat shutdown fails, and that failure is rethrown.
 */
export async function shutdownChatServices(
  chat: Pick<ChatService, "shutdown"> | undefined,
  bus: Pick<InMemoryEventBus, "close">,
): Promise<void> {
  try {
    await chat?.shutdown();
  } finally {
    bus.close();
  }
}
