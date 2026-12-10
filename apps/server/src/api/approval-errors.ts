export type ApprovalRequestErrorCode = "stale" | "expired" | "hash_mismatch" | "not_reviewable";

/** A decision that cannot apply. Fixed text: a thrown message is never forwarded (ADR-0016). */
export class ApprovalRequestError extends Error {
  readonly code: ApprovalRequestErrorCode;

  constructor(code: ApprovalRequestErrorCode) {
    super("The approval request cannot be applied.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}
