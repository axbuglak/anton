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
