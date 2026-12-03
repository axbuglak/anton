import {
  createFetchHttpClient,
  DEFAULT_RETRY_POLICY,
  IbmGatewayProvider,
  type CallEvent,
  type HttpClient,
  type ModelProvider,
} from "@anton/model-providers";
import type {
  GatewayConfig,
  IbmGatewayEnvConfig,
  ModelProviderName,
} from "../config/app-config.js";

export interface ModelProviderDependencies {
  /** Defaults to the real fetch client. Tests inject a fake. */
  readonly http?: HttpClient;
  /** The provider reports ids, status, error kind and latency only: safe to log. */
  readonly onCall?: (event: CallEvent) => void;
}

type ProviderBuilder = (
  gateway: IbmGatewayEnvConfig,
  dependencies: ModelProviderDependencies,
) => ModelProvider;

// Factory keyed by MODEL_PROVIDER: a new provider is one more entry.
const PROVIDER_BUILDERS: Record<ModelProviderName, ProviderBuilder> = {
  "ibm-gateway": (gateway, { http = createFetchHttpClient(), onCall }) =>
    new IbmGatewayProvider(
      {
        baseUrl: gateway.baseUrl,
        apiKey: gateway.apiKey,
        model: gateway.model,
        timeoutMs: gateway.timeoutMs,
        retry: { ...DEFAULT_RETRY_POLICY, maxRetries: gateway.maxRetries },
      },
      onCall === undefined ? { http } : { http, onCall },
    ),
};

/** Returns undefined when no provider is selected, so the server still starts without a model. */
export function createModelProvider(
  gateway: GatewayConfig,
  dependencies: ModelProviderDependencies = {},
): ModelProvider | undefined {
  if (gateway.provider === undefined) {
    return undefined;
  }
  return PROVIDER_BUILDERS[gateway.provider](gateway, dependencies);
}

/** The model the provider built by `createModelProvider` talks to, or null when there is none. */
export function modelIdOf(gateway: GatewayConfig): string | null {
  return gateway.provider === undefined ? null : gateway.model;
}
