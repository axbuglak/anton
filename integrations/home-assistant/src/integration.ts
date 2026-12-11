import type { Clock, ScopedSyncCursors } from "@anton/domain";
import { createIntegration, createToolSet } from "@anton/tool-registry";
import type {
  Integration,
  IntegrationEventBus,
  IntegrationHealthBody,
  IntegrationLogger,
} from "@anton/tool-registry";
import { createHaClient } from "./client.js";
import type { HaClient } from "./client.js";
import {
  HOME_ASSISTANT_INTEGRATION_ID,
  homeAssistantConfigSchema,
  toWebSocketUrl,
} from "./config.js";
import { createEntityPolicy } from "./entity-policy.js";
import type { EntityPolicy } from "./entity-policy.js";
import {
  STATE_CHANGED_EVENT_TYPE,
  createEntityRateLimiter,
  ruleFires,
  stateChangedPayloadSchema,
  toStateChangedEvent,
} from "./events.js";
import type { StateChangedEvent, StateChangedPayload } from "./events.js";
import { createNativeSocket } from "./socket.js";
import type { Scheduler, SocketFactory } from "./socket.js";
import { createCallServiceTool, createGetStateTool } from "./tools.js";

export interface HomeAssistantIntegrationDeps {
  readonly config: unknown;
  readonly clock: Clock;
  readonly cursors?: ScopedSyncCursors;
  readonly logger?: IntegrationLogger;
  readonly events?: IntegrationEventBus;
  readonly operationTimeoutMs?: number;
  /** Hands an external event to the dispatcher. Absent: state changes are cached and nothing more. */
  readonly dispatchEvent?: (event: StateChangedEvent) => Promise<unknown>;
  /** A user-written notify rule fired. Ids only: the host builds the fixed notification text. */
  readonly onRuleFired?: (match: { readonly ruleId: string; readonly entityId: string }) => void;
  /** Replaced by tests. Production uses Node's global WebSocket. */
  readonly createSocket?: SocketFactory;
  readonly scheduler?: Scheduler;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly requestTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly pingIntervalMs?: number;
}

export interface HomeAssistantIntegration {
  readonly integration: Integration;
  readonly entities: EntityPolicy;
  /** The live client, for tests and leak checks. Tools and events are the only users. */
  readonly client: HaClient;
}

function stateWord(state: string): string {
  return state === "auth_failed" ? "auth_failed" : state;
}

/**
 * Home Assistant as an integration (P7-08, ADR-0058). Start opens the WebSocket in the
 * background and returns at once: a Home Assistant that is down is `degraded` health, never a
 * failed start. Stop closes the socket and cancels every timer. The model sees allowed entities
 * only. State changes of allowed entities go to the dispatcher as external events, and the one
 * thing that may follow is a user-configured notification: there is no path from an event to a
 * service call (the event code never receives the client).
 */
export function createHomeAssistantIntegration(
  deps: HomeAssistantIntegrationDeps,
): HomeAssistantIntegration {
  // `build` runs inside `createIntegration`; the holder is how the parts come back out.
  const parts: { entities?: EntityPolicy; client?: HaClient } = {};
  const integration = createIntegration({
    id: HOME_ASSISTANT_INTEGRATION_ID,
    displayName: "Home Assistant",
    configSchema: homeAssistantConfigSchema,
    config: deps.config,
    clock: deps.clock,
    ...(deps.cursors === undefined ? {} : { cursors: deps.cursors }),
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    ...(deps.events === undefined ? {} : { events: deps.events }),
    ...(deps.operationTimeoutMs === undefined
      ? {}
      : { operationTimeoutMs: deps.operationTimeoutMs }),
    build: (config) => {
      const url = toWebSocketUrl(config.url);
      if (url === undefined) throw new Error("unreachable: the schema checked the URL");
      const policy = createEntityPolicy(config.entities);
      const limiter = createEntityRateLimiter(() => deps.clock.now().getTime());
      const built = createHaClient({
        url,
        token: config.token,
        createSocket: deps.createSocket ?? createNativeSocket,
        acceptEntity: (entityId) => policy.canRead(entityId),
        now: () => deps.clock.now(),
        ...(deps.scheduler === undefined ? {} : { scheduler: deps.scheduler }),
        ...(deps.backoffBaseMs === undefined ? {} : { backoffBaseMs: deps.backoffBaseMs }),
        ...(deps.backoffMaxMs === undefined ? {} : { backoffMaxMs: deps.backoffMaxMs }),
        ...(deps.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: deps.requestTimeoutMs }),
        ...(deps.handshakeTimeoutMs === undefined
          ? {}
          : { handshakeTimeoutMs: deps.handshakeTimeoutMs }),
        ...(deps.pingIntervalMs === undefined ? {} : { pingIntervalMs: deps.pingIntervalMs }),
      });
      parts.entities = policy;
      parts.client = built;
      const fireRules = (payload: StateChangedPayload): void => {
        for (const rule of config.notify) {
          if (ruleFires(rule, payload)) {
            deps.onRuleFired?.({ ruleId: rule.id, entityId: rule.entityId });
          }
        }
      };
      let unlisten: (() => void) | undefined;
      return {
        permissions: ["homeassistant.control", "homeassistant.read"],
        tools: createToolSet([
          createGetStateTool({ client: built, entities: policy }),
          createCallServiceTool({ client: built, entities: policy }),
        ]),
        subscriptions: [
          {
            type: STATE_CHANGED_EVENT_TYPE,
            handle: (event) => {
              const payload = stateChangedPayloadSchema.safeParse(event.payload);
              if (!payload.success) return;
              fireRules(payload.data);
            },
          },
        ],
        start: () => {
          unlisten = built.onStateChange((change) => {
            // Validate first: only a change that would be delivered uses up the rate budget.
            const event = toStateChangedEvent(change);
            if (event === null || deps.dispatchEvent === undefined) return;
            if (!limiter.allow(change.entityId)) {
              // The flood limit must not hide a transition the user asked to hear about.
              fireRules(event.payload);
              return;
            }
            deps.dispatchEvent(event).catch(() => {
              // A refused event (rate limit, too old) is already counted by the dispatcher.
            });
          });
          built.start();
        },
        stop: () => {
          unlisten?.();
          unlisten = undefined;
          built.stop();
        },
        health: (): IntegrationHealthBody => {
          const status = built.status();
          const detail = {
            state: stateWord(status.state),
            circuit: null,
            inFlightCalls: status.inFlight,
            failedAttempts: status.failedAttempts,
          };
          switch (status.state) {
            case "auth_failed":
              return { status: "error", errorCode: "auth_failed", detail };
            case "connected":
              return { status: "ok", errorCode: null, detail };
            case "stopped":
              return { status: "ok", errorCode: null, detail };
            default:
              return { status: "degraded", errorCode: "unavailable", detail };
          }
        },
      };
    },
  });
  if (parts.entities === undefined || parts.client === undefined) {
    throw new Error("The Home Assistant integration was not built.");
  }
  return { integration, entities: parts.entities, client: parts.client };
}
