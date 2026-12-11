import {
  STATE_CHANGED_EVENT_TYPE,
  createHomeAssistantIntegration,
  loadHomeAssistantConfig,
  stateChangedPayloadSchema,
} from "@anton/integration-home-assistant";
import type {
  Scheduler,
  SocketFactory,
  StateChangedEvent,
} from "@anton/integration-home-assistant";
import type { Clock, Permission } from "@anton/domain";
import { defineEvent } from "@anton/jobs";
import type { EventDispatcher, NotificationService } from "@anton/jobs";
import type {
  Integration,
  IntegrationEventBus,
  IntegrationLogger,
  ToolRegistry,
} from "@anton/tool-registry";
import type { AppConfig } from "./config/app-config.js";
import type { Logger } from "./logging/logger.js";

/** The external event Home Assistant state changes are dispatched as (ADR-0052, ADR-0058). */
export const HOME_ASSISTANT_EVENT_DEFINITIONS = [
  defineEvent({
    type: STATE_CHANGED_EVENT_TYPE,
    category: "external",
    payload: stateChangedPayloadSchema,
  }),
];

const EMPTY: ReadonlySet<Permission> = new Set();
const READ_ONLY: ReadonlySet<Permission> = new Set<Permission>(["homeassistant.read"]);

export interface HomeAssistantWiring {
  /** Present only when URL, token and at least one allowed entity are configured. */
  readonly integration: Integration | undefined;
  /** `homeassistant.read` when configured. `homeassistant.control` is never granted to a run. */
  readonly granted: ReadonlySet<Permission>;
}

/**
 * Registers the Home Assistant tools only when it is fully configured (otherwise it is
 * `not_configured` and nothing exists for the model). The dispatcher does not exist yet when the
 * integration is built, so events go through a late-bound reference.
 *
 * Read is a run grant like `memory.read` and `browser.read`: the tool is low risk and limited to
 * the entities the user listed. Control is NOT granted: it is in the per-call list, so a call
 * runs only on a consumed approval (ADR-0039, ADR-0058).
 */
export async function wireHomeAssistantIntegration(parts: {
  readonly registry: ToolRegistry | undefined;
  readonly config: AppConfig;
  readonly logger: Pick<Logger, "info">;
  readonly clock: Clock;
  readonly integrationLogger?: IntegrationLogger;
  /** Read when an event is dispatched or a subscription is made: the jobs stack comes later. */
  readonly dispatcher: () => EventDispatcher | undefined;
  readonly notifications: Pick<NotificationService, "notifyIntegrationRule">;
  /** Test seams: a mocked socket and a manual scheduler. Production uses Node's WebSocket. */
  readonly createSocket?: SocketFactory;
  readonly scheduler?: Scheduler;
}): Promise<HomeAssistantWiring> {
  const { registry, config, logger } = parts;
  if (registry === undefined) {
    logger.info({ enabled: false }, "home assistant disabled: no tool registry");
    return { integration: undefined, granted: EMPTY };
  }
  const loaded = await loadHomeAssistantConfig(config.homeAssistant);
  if (loaded === undefined) {
    logger.info({ enabled: false }, "home assistant disabled: not configured");
    return { integration: undefined, granted: EMPTY };
  }
  const events: IntegrationEventBus = {
    subscribe: (type, handler) => {
      const dispatcher = parts.dispatcher();
      if (dispatcher === undefined) return () => undefined;
      return dispatcher.subscribe(type, (event) => handler(toIntegrationEvent(event), undefined));
    },
  };
  const { integration } = createHomeAssistantIntegration({
    config: loaded,
    clock: parts.clock,
    events,
    ...(parts.createSocket === undefined ? {} : { createSocket: parts.createSocket }),
    ...(parts.scheduler === undefined ? {} : { scheduler: parts.scheduler }),
    ...(parts.integrationLogger === undefined ? {} : { logger: parts.integrationLogger }),
    dispatchEvent: (event: StateChangedEvent) => {
      const dispatcher = parts.dispatcher();
      return dispatcher === undefined ? Promise.resolve() : dispatcher.dispatch(event);
    },
    onRuleFired: ({ ruleId, entityId }) => {
      parts.notifications.notifyIntegrationRule({
        integration: "home_assistant",
        ruleId,
        entityId,
      });
    },
  });
  integration.tools.register(registry);
  return { integration, granted: READ_ONLY };
}

function toIntegrationEvent(event: {
  readonly id: string;
  readonly type: string;
  readonly category: string;
  readonly occurredAt: string;
  readonly payload: unknown;
}) {
  return {
    id: event.id,
    type: event.type,
    category: event.category,
    occurredAt: event.occurredAt,
    payload: event.payload,
  };
}
