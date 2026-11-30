import type { ModelCapabilities } from "./capabilities.js";
import type { GenerateOptions, ModelRequest, ModelResponse } from "./request.js";
import type { ModelStreamEvent } from "./stream-events.js";

/**
 * The seam between the agent runtime and any model vendor (Strategy). The runtime depends on this
 * interface only. Adapters implement it and keep vendor request and response shapes private.
 *
 * Failures of `generate` throw a `ProviderError`. A `stream` never throws once it has started: it
 * ends with an `error` event instead. Both refuse unsupported features with an
 * `UnsupportedCapabilityError` before sending anything.
 */
export interface ModelProvider {
  readonly id: string;
  getCapabilities(): Promise<ModelCapabilities>;
  generate(request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse>;
  stream(request: ModelRequest, options?: GenerateOptions): AsyncIterable<ModelStreamEvent>;
  cancel?(requestId: string): Promise<void>;
}
