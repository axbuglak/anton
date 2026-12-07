import type { Redactor } from "@anton/agent-runtime";
import type { ChatRepositories, EventBus } from "@anton/domain";
import type { ChatService } from "../application/index.js";
import type { IntervalScheduler } from "../sse/interval-scheduler.js";
import type { SseConnectionRegistry } from "../sse/sse-connection-registry.js";

/** Everything the chat routes need. Built by the composition root, so routes never construct services. */
export interface ChatApiDeps {
  /** Undefined without a configured provider: sends and cancels answer 503 `model_unavailable`. */
  readonly chat: ChatService | undefined;
  readonly repositories: ChatRepositories;
  readonly bus: EventBus;
  /** Masks secrets in tool previews before they leave the server (ADR-0027). */
  readonly redactor: Redactor;
  readonly sse: {
    readonly registry: SseConnectionRegistry;
    readonly scheduleInterval: IntervalScheduler;
  };
}
