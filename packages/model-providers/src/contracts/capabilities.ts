import type { ModelRequest } from "./request.js";

/** What a provider can do. Every flag is explicit: absent support is `false`, never assumed. */
export interface ModelCapabilities {
  readonly streaming: boolean;
  readonly toolCalling: boolean;
  readonly parallelToolCalls: boolean;
  readonly structuredOutput: boolean;
  readonly imageInput: boolean;
  readonly audioInput: boolean;
  readonly audioOutput: boolean;
  readonly cancellation: boolean;
  /** Context window in tokens, or null when the provider does not say. */
  readonly contextLength: number | null;
}

export type BooleanCapability = {
  [Name in keyof ModelCapabilities]: ModelCapabilities[Name] extends boolean ? Name : never;
}[keyof ModelCapabilities];

export class UnsupportedCapabilityError extends Error {
  readonly providerId: string;
  readonly capability: BooleanCapability;

  constructor(providerId: string, capability: BooleanCapability) {
    super(`Provider "${providerId}" does not support ${capability}`);
    this.name = "UnsupportedCapabilityError";
    this.providerId = providerId;
    this.capability = capability;
  }
}

export function requireCapability(
  providerId: string,
  capabilities: ModelCapabilities,
  capability: BooleanCapability,
): void {
  if (!capabilities[capability]) {
    throw new UnsupportedCapabilityError(providerId, capability);
  }
}

export type RequestMode = "generate" | "stream";

/**
 * Refuses a request that needs a feature the provider lacks. Adapters call this first, so an
 * unsupported feature fails loudly instead of being dropped or faked.
 */
export function assertRequestSupported(
  providerId: string,
  capabilities: ModelCapabilities,
  request: ModelRequest,
  mode: RequestMode,
): void {
  if (mode === "stream") {
    requireCapability(providerId, capabilities, "streaming");
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    requireCapability(providerId, capabilities, "toolCalling");
  }
  if (request.responseSchema !== undefined) {
    requireCapability(providerId, capabilities, "structuredOutput");
  }
  if (containsImage(request)) {
    requireCapability(providerId, capabilities, "imageInput");
  }
}

function containsImage(request: ModelRequest): boolean {
  return request.messages.some(
    (message) => message.role === "user" && message.content.some((part) => part.type === "image"),
  );
}
