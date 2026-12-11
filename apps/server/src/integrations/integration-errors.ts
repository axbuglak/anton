export type IntegrationRequestErrorCode = "not_found" | "stale_review" | "config_disabled";

/** A change that cannot apply. Fixed text: a thrown message is never forwarded (ADR-0016). */
export class IntegrationRequestError extends Error {
  readonly code: IntegrationRequestErrorCode;

  constructor(code: IntegrationRequestErrorCode) {
    super("The integration request cannot be applied.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

/**
 * An integration could not be stopped. Not a request error: the user did nothing wrong, so it is
 * an opaque 500 with no detail, and nothing was changed (the integration is started again).
 */
export class IntegrationStopError extends Error {
  constructor() {
    super("The integration could not be stopped.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
  }
}
