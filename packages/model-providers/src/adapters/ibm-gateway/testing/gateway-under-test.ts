import { DEFAULT_RETRY_POLICY, DEFAULT_TIMEOUT_MS } from "../config.js";
import type { IbmGatewayConfig } from "../config.js";
import { createFetchHttpClient } from "../fetch-http-client.js";
import { IbmGatewayProvider } from "../ibm-gateway-provider.js";
import type { IbmGatewayDependencies } from "../ibm-gateway-provider.js";
import { startMockGateway } from "./mock-gateway-server.js";
import type { MockGateway, MockReply } from "./mock-gateway-server.js";

/** Obviously fake. The mock gateway accepts exactly this key. */
export const TEST_API_KEY = "sk-test-key-not-real-0000";
export const TEST_MODEL = "claude-sonnet-5-5";

export interface GatewayUnderTest {
  readonly provider: IbmGatewayProvider;
  readonly gateway: MockGateway;
}

export interface GatewayUnderTestOptions {
  readonly replies: readonly MockReply[];
  readonly config?: Partial<IbmGatewayConfig>;
  readonly dependencies?: Partial<IbmGatewayDependencies>;
  /** Appended to the mock's base URL, for example a trailing slash. */
  readonly baseUrlSuffix?: string;
}

/**
 * Starts a mock gateway and builds the real `IbmGatewayProvider` (with the real fetch client)
 * pointed at it. The caller must dispose the gateway.
 */
export async function startGatewayUnderTest(
  options: GatewayUnderTestOptions,
): Promise<GatewayUnderTest> {
  const gateway = await startMockGateway({
    expectedApiKey: TEST_API_KEY,
    replies: options.replies,
  });
  const provider = new IbmGatewayProvider(
    {
      baseUrl: `${gateway.baseUrl}${options.baseUrlSuffix ?? ""}`,
      apiKey: TEST_API_KEY,
      model: TEST_MODEL,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      retry: DEFAULT_RETRY_POLICY,
      ...options.config,
    },
    { http: createFetchHttpClient(), ...options.dependencies },
  );
  return { provider, gateway };
}
