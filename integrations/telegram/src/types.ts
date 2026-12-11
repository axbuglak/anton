import { NOTIFICATION_KINDS } from "@anton/domain";
import { z } from "zod";

// Ports (what the server gives the integration) and the closed shapes of outbound work. The
// integration never imports the chat use case, the approval service or the job queue: the
// composition root implements these small interfaces over them (dependencies point inward).

export const TELEGRAM_INTEGRATION_ID = "telegram";
export const TELEGRAM_UPDATE_EVENT_TYPE = "telegram.update";
export const TELEGRAM_DELIVER_JOB_TYPE = "telegram.deliver";
export const TELEGRAM_MAX_DELIVERY_ATTEMPTS = 8;

/** Cursor names (`sync_cursors`): opaque positions and one opaque id, never content. */
export const UPDATES_CURSOR = "updates";
export const CONVERSATION_CURSOR = "conversation";
/** The id of the run whose answer is still owed, so a restart can pick the wait up again. */
export const RUN_CURSOR = "run";

export type SendResult =
  | { readonly status: "started"; readonly runId: string }
  | { readonly status: "busy" | "gone" | "invalid" | "unavailable" };

export type RunEnd = "completed" | "failed" | "cancelled" | "interrupted";

export type AnswerResult =
  | { readonly status: "text"; readonly text: string }
  | { readonly status: "empty" | "failed" | "cancelled" | "interrupted" | "missing" };

export interface TelegramChatPort {
  /** A new, empty conversation for the bot. Returns its id. */
  createConversation(): string;
  /**
   * The normal send-message use case: the same path as the web client. The text is untrusted data
   * and becomes an ordinary user message.
   */
  send(conversationId: string, text: string): SendResult;
  /** Calls `onEnd` once when the run reaches a terminal state (also when it already has). */
  observeRun(runId: string, onEnd: (end: RunEnd) => void): () => void;
  /** The final answer of a finished run, read from storage. */
  readAnswer(runId: string): AnswerResult;
}

export interface TelegramApprovalView {
  readonly id: string;
  readonly runId: string;
  readonly conversationId: string | null;
  readonly toolName: string;
  readonly risk: "low" | "medium" | "high";
  /** The server-computed summary the web card shows. Untrusted display text. */
  readonly summary: string;
  /** The STORED hash of the approval. */
  readonly argumentsHash: string;
  /** UTC ISO. */
  readonly expiresAt: string;
  readonly status: "pending" | "approved" | "rejected" | "expired" | "revoked" | "consumed";
  readonly overdue: boolean;
  /** The persisted call still hashes to the approval and is complete: Approve may be offered. */
  readonly reviewable: boolean;
  /**
   * The summary shows every argument value that matters (declared per tool, default false).
   * Telegram offers Approve only then: it cannot show the exact arguments.
   */
  readonly fullyShown: boolean;
}

export type DecisionOutcome =
  | { readonly outcome: "decided"; readonly status: "approved" | "rejected" }
  | {
      readonly outcome: "stale" | "expired" | "not_found" | "not_reviewable" | "unreadable";
    };

/** The ports below are implemented in `apps/server` over the real services. */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** What the poller needs to hand an update to the P7-04 event dispatcher. */
export interface TelegramEventSink {
  /** Rejects with an error that has a closed `code` (an `EventDispatchError`). */
  dispatch(event: {
    readonly id: string;
    readonly type: string;
    readonly occurredAt: string;
    readonly payload: unknown;
  }): Promise<{ readonly status: "dispatched" | "duplicate"; readonly failed: number }>;
}

/** One audit row per sender, reason and window: the keyed hash only, never the id or any content. */
export interface TelegramAudit {
  senderRejected(fact: {
    readonly source: "message" | "callback";
    readonly reason:
      "user_not_allowed" | "chat_not_allowed" | "chat_not_private" | "sender_unknown";
    readonly senderHash: string | undefined;
  }): void;
}

/** At-least-once effects for the pieces of one answer: a retry never resends a delivered piece. */
export interface TelegramEffectGuard {
  once(key: string, effect: () => Promise<void>): Promise<void>;
}

export interface TelegramApprovalPort {
  view(approvalId: string): TelegramApprovalView | undefined;
  /**
   * Decides through the SAME path as the approval API: the stored hash echo, the reviewable check,
   * the compare-and-swap decision and the resume. The actor is the fixed `user`.
   */
  decide(approvalId: string, decision: "approve" | "reject", echoedHash: string): DecisionOutcome;
}

/** Hands a delivery job to the durable queue. The same key never makes a second job. */
export interface TelegramOutbox {
  enqueue(job: OutboundJob, idempotencyKey: string): void;
}

/** Counts and closed codes only. */
export interface TelegramLog {
  info(fields: Readonly<Record<string, string | number | boolean>>, message: string): void;
  warn(fields: Readonly<Record<string, string | number | boolean>>, message: string): void;
}

// --- fixed texts -------------------------------------------------------------------------------

export const REPLY_CODES = [
  "start",
  "help",
  "new",
  "too_long",
  "unsupported",
  "busy",
  "unavailable",
  "invalid",
  "stale",
  "new_limited",
  "approval_web",
  "run_failed",
  "run_cancelled",
  "run_interrupted",
] as const;
export type ReplyCode = (typeof REPLY_CODES)[number];

export const REPLY_TEXTS: Readonly<Record<ReplyCode, string>> = {
  start: "Anton is connected. Send a text message to chat. /help lists the commands.",
  help: "Send a text message and Anton answers here. Commands: /new starts a new conversation, /help shows this text. Approvals arrive with buttons.",
  new: "Started a new conversation.",
  too_long: "That message is too long. Please send at most 4096 characters.",
  unsupported: "Only plain text messages are supported.",
  busy: "Anton is still working on your previous message. Please wait for the answer, then send again.",
  unavailable: "Anton cannot take new messages right now. Please try again in a moment.",
  invalid: "That message could not be read. Please send plain text.",
  approval_web: "An approval is waiting in the Anton web app. Open it to decide.",
  new_limited: "Too many new conversations. Please try again later.",
  stale: "Anton was not listening when that arrived, so it was skipped. Please send it again.",
  run_failed: "That request failed. Details are in the Anton web app.",
  run_cancelled: "That request was cancelled.",
  run_interrupted: "That request was interrupted. Please send it again.",
};

export const CALLBACK_CODES = [
  "approved",
  "rejected",
  "stale",
  "expired",
  "gone",
  "invalid",
  "not_reviewable",
  "error",
] as const;
export type CallbackCode = (typeof CALLBACK_CODES)[number];

export const CALLBACK_TEXTS: Readonly<Record<CallbackCode, string>> = {
  approved: "Approved.",
  rejected: "Rejected.",
  stale: "This approval is no longer open.",
  expired: "This approval has expired.",
  gone: "This approval no longer exists.",
  invalid: "That button is not valid.",
  not_reviewable: "Open Anton to review this approval.",
  error: "The decision could not be recorded. Open Anton.",
};

/** Outcomes that close the message: the buttons are removed and the text replaced. */
export const CLOSING_CALLBACK_CODES: ReadonlySet<CallbackCode> = new Set([
  "approved",
  "rejected",
  "stale",
  "expired",
  "gone",
]);

export const EMPTY_ANSWER_TEXT = "Done. There is no text answer.";
export const MISSING_ANSWER_TEXT = "The answer is not available. Open the Anton web app.";
export const TRUNCATED_ANSWER_TEXT = "The rest of the answer is in the Anton web app.";

/** Fixed phrases per notification kind (ADR-0054, ADR-0055). No title, body or job detail. */
export const NOTICE_TEXTS: Readonly<Record<(typeof NOTIFICATION_KINDS)[number], string>> = {
  reminder: "Reminder: a reminder fired. Open Anton to see it.",
  approval_needed: "Approval needed. Open Anton to review it.",
  job_failed: "A background job failed. Open Anton for details.",
  integration_error: "An integration has a problem. Open Anton for details.",
};

// --- outbound job payloads (ids and closed codes only) ----------------------------------------------

const chatIdSchema = z.number().int();

export const outboundJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), chatId: chatIdSchema, code: z.enum(REPLY_CODES) }),
  z.strictObject({
    kind: z.literal("answer"),
    chatId: chatIdSchema,
    runId: z.string().regex(/^run_[A-Za-z0-9]{1,64}$/),
  }),
  z.strictObject({
    kind: z.literal("approval"),
    chatId: chatIdSchema,
    approvalId: z.string().regex(/^apr_[A-Za-z0-9]{1,64}$/),
  }),
  z.strictObject({
    kind: z.literal("callback_result"),
    chatId: chatIdSchema,
    callbackQueryId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    messageId: z.number().int().optional(),
    code: z.enum(CALLBACK_CODES),
  }),
  z.strictObject({
    kind: z.literal("notice"),
    chatId: chatIdSchema,
    notificationKind: z.enum(NOTIFICATION_KINDS),
    notificationId: z.string().regex(/^ntf_[A-Za-z0-9]{1,64}$/),
  }),
]);
export type OutboundJob = z.infer<typeof outboundJobSchema>;

/** Needs re-verification: the documented shape is `<bot id>:<secret of letters, digits, _ and ->`. */
export const TELEGRAM_TOKEN_PATTERN = /^[0-9]{3,20}:[A-Za-z0-9_-]{16,100}$/;

const inboundIdSchema = z.number().int();

/**
 * One owner update as the service sees it, built from the parsed update. Text is untrusted data,
 * capped at the Telegram limit: a longer one is replaced by `tooLong` and never passed on. It is
 * never stored by the integration itself (it only becomes a user message through `sendMessage`).
 */
export const inboundUpdateSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("message"),
    updateId: inboundIdSchema.min(0),
    chatId: inboundIdSchema,
    text: z.string().max(4096).optional(),
    tooLong: z.boolean(),
    forwarded: z.boolean(),
    stale: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("callback"),
    updateId: inboundIdSchema.min(0),
    chatId: inboundIdSchema,
    callbackId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    messageId: inboundIdSchema.optional(),
    data: z.string().max(64).optional(),
  }),
]);
export type InboundUpdate = z.infer<typeof inboundUpdateSchema>;

export const telegramConfigSchema = z
  .strictObject({
    // Needs re-verification: the documented token shape is `<bot id>:<secret>`. Only a loose shape
    // check here; Telegram itself is the judge (a bad token answers 401 and shows as auth_failed).
    botToken: z.string().regex(TELEGRAM_TOKEN_PATTERN),
    allowedUserIds: z.array(chatIdSchema.positive()).min(1).max(15),
    allowedChatIds: z.array(chatIdSchema.positive()).min(1).max(15),
  })
  .refine(
    (config) => config.allowedUserIds.some((id) => config.allowedChatIds.includes(id)),
    // The field name only: a refine message must not quote an id.
    { path: ["allowedChatIds"], error: "no chat id equals an allowed user id" },
  );
export type TelegramConfig = z.infer<typeof telegramConfigSchema>;

/** Why a delivery failed. The queue retries only `retryable` ones. A fixed message, a closed code. */
export class TelegramDeliveryError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, retryable: boolean) {
    super(`Telegram delivery failed: ${code}.`);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
    this.retryable = retryable;
  }
}
