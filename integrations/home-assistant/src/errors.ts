import type { IntegrationErrorCode } from "@anton/tool-registry";

/** The closed codes this integration raises. Every one is also on the integration contract list. */
export type HomeAssistantErrorCode = Extract<
  IntegrationErrorCode,
  "unavailable" | "timeout" | "auth_failed" | "bad_response" | "server_busy" | "config_invalid"
>;

/**
 * A failure talking to Home Assistant. The message is fixed per code and never carries anything
 * Home Assistant said, a URL or the token (`integrationErrorCodeOf` reads `code` only).
 */
export class HomeAssistantError extends Error {
  readonly code: HomeAssistantErrorCode;

  constructor(code: HomeAssistantErrorCode) {
    super(`Home Assistant request failed: ${code}.`);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

/** The one text a user or the model sees when the socket is down. */
export const UNREACHABLE_MESSAGE = "Home Assistant is unreachable.";
