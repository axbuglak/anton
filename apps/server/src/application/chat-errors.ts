export type SendMessageErrorCode =
  | "invalid_text"
  | "conversation_not_found"
  | "conversation_archived"
  | "conversation_busy"
  | "capacity_exceeded"
  | "shutting_down";

// Errors get logged and the text is user content. So the text is fixed per code.
const FIXED_MESSAGES: Record<SendMessageErrorCode, string> = {
  invalid_text: "The message text is not valid.",
  conversation_not_found: "Conversation not found.",
  conversation_archived: "The conversation is archived.",
  conversation_busy: "The conversation already has a run in progress.",
  capacity_exceeded: "Too many runs are in progress.",
  shutting_down: "The server is shutting down.",
};

/** Rejection of a send before any run starts. Carries no cause: it could quote user text. */
export class SendMessageError extends Error {
  readonly code: SendMessageErrorCode;

  constructor(code: SendMessageErrorCode) {
    super(FIXED_MESSAGES[code]);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}
