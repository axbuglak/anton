export { IntegrationConfigError, safeIssuePaths } from "./config-error.js";
export { createIntegration } from "./create-integration.js";
export {
  IntegrationError,
  integrationErrorCodeOf,
  isIntegrationErrorCode,
} from "./integration-error.js";
export {
  INTEGRATION_CIRCUIT_STATES,
  INTEGRATION_ERROR_CODES,
  INTEGRATION_HEALTH_STATUSES,
} from "./integration.js";
export type {
  Integration,
  IntegrationBehavior,
  IntegrationCircuitState,
  IntegrationContext,
  IntegrationErrorCode,
  IntegrationEvent,
  IntegrationEventBus,
  IntegrationEventSubscription,
  IntegrationHealthBody,
  IntegrationHealthDetail,
  IntegrationHealthReport,
  IntegrationHealthStatus,
  IntegrationLogger,
  IntegrationLifecycleState,
  IntegrationSpec,
  IntegrationTools,
} from "./integration.js";
export { createDynamicTools, createToolSet } from "./tool-set.js";
export { integrationContractChecks, runIntegrationContractTests } from "./contract-checks.js";
export type {
  IntegrationContractCheck,
  IntegrationContractHarness,
  IntegrationFixture,
  TestRunner,
} from "./contract-checks.js";
