export { createHomeAssistantIntegration } from "./integration.js";
export type { HomeAssistantIntegration, HomeAssistantIntegrationDeps } from "./integration.js";
export {
  ENTITY_ID_PATTERN,
  HOME_ASSISTANT_INTEGRATION_ID,
  homeAssistantConfigSchema,
  isPrivateHost,
  loadHomeAssistantConfig,
  toWebSocketUrl,
} from "./config.js";
export type { HomeAssistantConfig, HomeAssistantEnv, NotifyRule } from "./config.js";
export { createEntityPolicy, domainOf } from "./entity-policy.js";
export type { EntityPolicy } from "./entity-policy.js";
export {
  STATE_CHANGED_EVENT_TYPE,
  eventIdOf,
  ruleFires,
  stateChangedPayloadSchema,
  toStateChangedEvent,
} from "./events.js";
export type { StateChangedEvent, StateChangedPayload } from "./events.js";
export { CALL_SERVICE_TOOL_ID, GET_STATE_TOOL_ID, HOME_ASSISTANT_TRUST_LABEL } from "./tools.js";
export {
  HOME_ASSISTANT_CALL_SERVICE_TOOL_ID,
  HOME_ASSISTANT_DOMAIN_RISK,
  HOME_ASSISTANT_UNKNOWN_DOMAIN_RISK,
} from "./risk.js";
export { HomeAssistantError, UNREACHABLE_MESSAGE } from "./errors.js";
export { createHaClient } from "./client.js";
export type { HaClient, HaStateChange } from "./client.js";
export type { Scheduler, SocketFactory, SocketLike } from "./socket.js";
