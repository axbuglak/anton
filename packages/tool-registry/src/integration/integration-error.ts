import { INTEGRATION_ERROR_CODES } from "./integration.js";
import type { IntegrationErrorCode } from "./integration.js";

/** A failure of an integration, carrying one closed code and a fixed message (never upstream text). */
export class IntegrationError extends Error {
  readonly code: IntegrationErrorCode;

  constructor(code: IntegrationErrorCode) {
    super(`The integration failed: ${code}.`);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

export function isIntegrationErrorCode(value: unknown): value is IntegrationErrorCode {
  return (
    typeof value === "string" && (INTEGRATION_ERROR_CODES as readonly string[]).includes(value)
  );
}

/**
 * The closed code of any thrown value: its own `code` when that is on the list (an
 * `IntegrationError`, an `McpError`, a `WebSearchError` all use names from it), else the fallback.
 * The error's message is never read.
 */
export function integrationErrorCodeOf(
  error: unknown,
  fallback: IntegrationErrorCode,
): IntegrationErrorCode {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code: unknown }).code;
    if (isIntegrationErrorCode(code)) return code;
  }
  return fallback;
}
