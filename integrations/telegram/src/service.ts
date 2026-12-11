import { createHash } from "node:crypto";
import type { NotificationKind } from "@anton/domain";
import type { BotApi, InlineKeyboard } from "./bot-api.js";
import { TelegramApiError } from "./bot-api.js";
import {
  decodeApprovalCallback,
  encodeApprovalCallback,
  verifyApprovalCallback,
} from "./callback-data.js";
import type { TelegramKeys } from "./callback-data.js";
import { capText, splitMessage, toPlainText, TELEGRAM_MAX_TEXT_CHARS } from "./text.js";
import {
  CALLBACK_TEXTS,
  CLOSING_CALLBACK_CODES,
  CONVERSATION_CURSOR,
  EMPTY_ANSWER_TEXT,
  MISSING_ANSWER_TEXT,
  NOTICE_TEXTS,
  REPLY_TEXTS,
  RUN_CURSOR,
  TRUNCATED_ANSWER_TEXT,
  TelegramDeliveryError,
  outboundJobSchema,
} from "./types.js";
import type {
  CallbackCode,
  InboundUpdate,
  OutboundJob,
  ReplyCode,
  RunEnd,
  Sleep,
  TelegramApprovalPort,
  TelegramChatPort,
  TelegramEffectGuard,
  TelegramLog,
  TelegramOutbox,
} from "./types.js";
import type { ScopedSyncCursors } from "@anton/domain";

/** A long answer is cut here: about six messages. The rest is one fixed pointer to the web app. */
export const MAX_ANSWER_PIECES = 6;
const START_GRACE_ATTEMPTS = 3;
/** `/new` creates a stored conversation: at most this many per hour (in memory, per process). */
export const MAX_NEW_CONVERSATIONS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
const MAX_RETRY_AFTER_SLEEP_MS = 10_000;
const COMMANDS: ReadonlySet<string> = new Set(["/start", "/help", "/new"]);
const MAX_SUMMARY_CHARS = 300;
const MAX_TOOL_NAME_CHARS = 80;

export interface ServiceDeps {
  readonly cursors: ScopedSyncCursors;
  readonly chat: TelegramChatPort;
  readonly approvals: TelegramApprovalPort;
  readonly outbox: TelegramOutbox;
  readonly guard: TelegramEffectGuard;
  readonly api: BotApi;
  readonly keys: TelegramKeys;
  readonly ownerChatIds: readonly number[];
  readonly allowedChatIds: ReadonlySet<number>;
  readonly sleep: Sleep;
  readonly log: TelegramLog;
  /** Masks secrets in anything model-derived before it leaves (the configured redactor). */
  readonly redact: (text: string) => string;
  readonly isActive: () => boolean;
  readonly nowMs: () => number;
  /** True once the integration was started at least once in this process. */
  readonly hasStarted: () => boolean;
}

export interface TelegramService {
  /** Handles one owner update, synchronously and within the dispatcher budget. Never throws. */
  handleInbound(job: InboundUpdate): void;
  /** Re-attaches the wait for a run that was in flight when the process stopped. */
  resumeObservation(): void;
  stopObservation(): void;
  onApprovalRequired(approvalId: string): void;
  notify(kind: NotificationKind, notificationId: string): void;
  /** `attempt` is the queue's attempt number: it decides if work that finds the bot stopped is dropped. */
  deliver(job: unknown, key: string, signal: AbortSignal, attempt: number): Promise<void>;
}

/**
 * Telegram cannot show the exact arguments, so Approve is offered only for a medium or low risk
 * tool whose summary is declared fully shown, and only while the persisted call is reviewable.
 * Everything else can be rejected here and approved in the web app.
 */
function canApproveHere(view: {
  readonly reviewable: boolean;
  readonly fullyShown: boolean;
  readonly risk: "low" | "medium" | "high";
}): boolean {
  return view.reviewable && view.fullyShown && view.risk !== "high";
}

function commandOf(text: string): string | undefined {
  if (!text.startsWith("/")) return undefined;
  const first = text.split(/\s/, 1)[0] ?? "";
  // Only the bare command. `/start@SomeBot` addresses a bot by name and this build does not know
  // its own username, so it is plain text (never a command meant for another bot).
  const name = first.toLowerCase();
  return COMMANDS.has(name) ? name : undefined;
}

/** A short, stable queue idempotency key: the same logical message never makes a second job. */
function shortKey(...parts: readonly string[]): string {
  return `tg_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24)}`;
}

function digestKey(key: string, part: number): string {
  return `tg:${createHash("sha256")
    .update(`${key}:${String(part)}`)
    .digest("hex")
    .slice(0, 40)}`;
}

export function createTelegramService(deps: ServiceDeps): TelegramService {
  const observers = new Map<string, () => void>();
  let newConversationTimes: number[] = [];

  /** True when `/new` may create another conversation now. */
  function takeNewConversationSlot(): boolean {
    const now = deps.nowMs();
    newConversationTimes = newConversationTimes.filter((at) => now - at < HOUR_MS);
    if (newConversationTimes.length >= MAX_NEW_CONVERSATIONS_PER_HOUR) return false;
    newConversationTimes.push(now);
    return true;
  }

  function reply(chatId: number, code: ReplyCode, key: string): void {
    deps.outbox.enqueue({ kind: "reply", chatId, code }, key);
  }

  function conversationId(): string | undefined {
    return deps.cursors.get(CONVERSATION_CURSOR);
  }

  function newConversation(): string {
    const id = deps.chat.createConversation();
    deps.cursors.set(CONVERSATION_CURSOR, id);
    return id;
  }

  // --- inbound ---------------------------------------------------------------------------------

  function observeRun(runId: string, chatId: number): void {
    if (observers.has(runId)) return;
    deps.cursors.set(RUN_CURSOR, runId);
    const stop = deps.chat.observeRun(runId, (end: RunEnd) => {
      observers.delete(runId);
      try {
        if (end === "completed") {
          deps.outbox.enqueue({ kind: "answer", chatId, runId }, shortKey("answer", runId));
        } else {
          const code: ReplyCode =
            end === "failed"
              ? "run_failed"
              : end === "cancelled"
                ? "run_cancelled"
                : "run_interrupted";
          deps.outbox.enqueue({ kind: "reply", chatId, code }, shortKey("end", runId));
        }
        // Cleared only after the delivery job is stored: a crash in between re-attaches on restart.
        deps.cursors.delete(RUN_CURSOR);
      } catch {
        deps.log.warn({ code: "enqueue_failed" }, "telegram answer could not be queued");
      }
    });
    observers.set(runId, stop);
  }

  function handleText(update: Extract<InboundUpdate, { kind: "message" }>) {
    const chatId = update.chatId;
    const base = String(update.updateId);
    const text = update.text;
    if (update.stale) {
      reply(chatId, "stale", shortKey(base, "stale"));
      return;
    }
    if (update.tooLong) {
      reply(chatId, "too_long", shortKey(base, "long"));
      return;
    }
    if (update.forwarded || text === undefined) {
      reply(chatId, "unsupported", shortKey(base, "unsupported"));
      return;
    }
    const command = commandOf(text.trim());
    if (command === "/start" || command === "/help") {
      reply(chatId, command === "/start" ? "start" : "help", shortKey(base, command));
      return;
    }
    if (command === "/new") {
      if (!takeNewConversationSlot()) {
        reply(chatId, "new_limited", shortKey(base, "newlimit"));
        return;
      }
      newConversation();
      reply(chatId, "new", shortKey(base, "new"));
      return;
    }
    // Everything else, an unknown command included, is plain user text.
    const first = deps.chat.send(conversationId() ?? newConversation(), text);
    const result = first.status === "gone" ? deps.chat.send(newConversation(), text) : first;
    switch (result.status) {
      case "started":
        observeRun(result.runId, chatId);
        return;
      case "busy":
        reply(chatId, "busy", shortKey(base, "busy"));
        return;
      case "invalid":
        reply(chatId, "invalid", shortKey(base, "invalid"));
        return;
      case "gone":
      case "unavailable":
        reply(chatId, "unavailable", shortKey(base, "unavailable"));
        return;
    }
  }

  function callbackCodeFor(update: Extract<InboundUpdate, { kind: "callback" }>): CallbackCode {
    if (update.data === undefined) return "invalid";
    const decoded = decodeApprovalCallback(update.data);
    if (decoded === undefined) return "invalid";
    const view = deps.approvals.view(decoded.approvalId);
    if (view === undefined) return "gone";
    // The MAC binds the button to this approval's STORED hash: a forged or reused button fails.
    if (!verifyApprovalCallback(deps.keys.macKey, decoded, view.argumentsHash)) return "invalid";
    if (view.status === "expired" || (view.status === "pending" && view.overdue)) return "expired";
    if (view.status !== "pending") return "stale";
    if (decoded.decision === "approve" && !canApproveHere(view)) return "not_reviewable";
    let outcome: ReturnType<TelegramApprovalPort["decide"]>;
    try {
      // The same path as the approval API: the stored hash is echoed, the decision is a
      // compare-and-swap, and the run resumes. The model has no way to reach this.
      outcome = deps.approvals.decide(decoded.approvalId, decoded.decision, view.argumentsHash);
    } catch {
      return "error";
    }
    switch (outcome.outcome) {
      case "decided":
        return outcome.status === "approved" ? "approved" : "rejected";
      case "expired":
        return "expired";
      case "stale":
        return "stale";
      case "not_found":
        return "gone";
      case "not_reviewable":
        return "not_reviewable";
      case "unreadable":
        return "error";
    }
  }

  function handleCallback(update: Extract<InboundUpdate, { kind: "callback" }>): void {
    const code = callbackCodeFor(update);
    // Always answered, so the button never spins. Only an owner's callback gets here.
    deps.outbox.enqueue(
      {
        kind: "callback_result",
        chatId: update.chatId,
        callbackQueryId: update.callbackId,
        ...(update.messageId === undefined ? {} : { messageId: update.messageId }),
        code,
      },
      shortKey(String(update.updateId), "cb"),
    );
  }

  function handleInbound(job: InboundUpdate): void {
    // Not active (stopping): throw BEFORE any side effect, so the dispatcher reports a failed
    // handler and the poller keeps the update (ADR-0057). Everything after this point either
    // finished or told the owner, and counts as handled.
    if (!deps.isActive()) throw new TelegramDeliveryError("stopped", true);
    try {
      if (job.kind === "message") handleText(job);
      else handleCallback(job);
    } catch {
      // The update was accepted but could not be processed: tell the owner, never lose it silently.
      deps.log.warn({ kind: job.kind }, "telegram update failed");
      if (job.kind === "message") {
        try {
          reply(job.chatId, "unavailable", shortKey(String(job.updateId), "error"));
        } catch {
          // The queue is unusable too: nothing more to do, the failure is logged above.
        }
      }
    }
  }

  // --- approvals and notices ---------------------------------------------------------------------

  function onApprovalRequired(approvalId: string): void {
    if (!deps.isActive()) return;
    const view = deps.approvals.view(approvalId);
    const own = conversationId();
    if (view === undefined) return;
    // Buttons only for approvals of the bot's own conversation. Any other approval is decided in
    // the web app: the owner gets one fixed pointer (no tool name, no summary).
    const ownConversation = own !== undefined && view.conversationId === own;
    for (const chatId of deps.ownerChatIds) {
      deps.outbox.enqueue(
        ownConversation
          ? { kind: "approval", chatId, approvalId }
          : { kind: "reply", chatId, code: "approval_web" },
        shortKey("approval", approvalId, String(chatId)),
      );
    }
  }

  function notify(kind: NotificationKind, notificationId: string): void {
    if (!deps.isActive()) return;
    for (const chatId of deps.ownerChatIds) {
      deps.outbox.enqueue(
        { kind: "notice", chatId, notificationKind: kind, notificationId },
        shortKey("notice", notificationId, String(chatId)),
      );
    }
  }

  // --- outbound ----------------------------------------------------------------------------------

  /** True when the call went through. False only when the integration was stopped meanwhile. */
  async function guarded(signal: AbortSignal, call: () => Promise<void>): Promise<boolean> {
    try {
      await call();
      return true;
    } catch (error) {
      if (!(error instanceof TelegramApiError)) {
        throw new TelegramDeliveryError("internal_error", false);
      }
      if (error.code === "aborted" || signal.aborted) return false;
      if (error.code === "rate_limited") {
        const waitMs = Math.min((error.retryAfterSeconds ?? 1) * 1000, MAX_RETRY_AFTER_SLEEP_MS);
        try {
          await deps.sleep(waitMs, signal);
        } catch {
          // Aborted while waiting: the integration was stopped.
          return false;
        }
        throw new TelegramDeliveryError("rate_limited", true);
      }
      const retryable =
        error.code === "network" || error.code === "timeout" || error.code === "server_error";
      throw new TelegramDeliveryError(error.code, retryable);
    }
  }

  async function sendPieces(
    chatId: number,
    pieces: readonly string[],
    key: string,
    signal: AbortSignal,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    for (const [index, text] of pieces.entries()) {
      if (signal.aborted || !deps.isActive()) return;
      await deps.guard.once(digestKey(key, index), async () => {
        const sent = await guarded(signal, () =>
          deps.api.sendMessage({
            chatId,
            text,
            ...(keyboard !== undefined && index === pieces.length - 1 ? { keyboard } : {}),
            signal,
          }),
        );
        // Not marked done: a stopped integration never claims a piece it did not send.
        if (!sent) throw new TelegramDeliveryError("stopped", true);
      });
    }
  }

  function answerPieces(text: string): string[] {
    const plain = toPlainText(deps.redact(text)).trim();
    if (plain === "") return [EMPTY_ANSWER_TEXT];
    const pieces = splitMessage(plain, TELEGRAM_MAX_TEXT_CHARS);
    if (pieces.length <= MAX_ANSWER_PIECES) return pieces;
    return [...pieces.slice(0, MAX_ANSWER_PIECES), TRUNCATED_ANSWER_TEXT];
  }

  function approvalKeyboard(
    view: NonNullable<ReturnType<TelegramApprovalPort["view"]>>,
  ): InlineKeyboard | undefined {
    const buttons = [];
    // Approve only where the summary shows everything that matters (ADR-0057).
    if (canApproveHere(view)) {
      const data = encodeApprovalCallback(deps.keys.macKey, view.id, "approve", view.argumentsHash);
      if (data !== undefined) buttons.push({ text: "Approve", callbackData: data });
    }
    const reject = encodeApprovalCallback(deps.keys.macKey, view.id, "reject", view.argumentsHash);
    if (reject !== undefined) buttons.push({ text: "Reject", callbackData: reject });
    return buttons.length === 0 ? undefined : { rows: [buttons] };
  }

  async function deliverApproval(
    job: Extract<OutboundJob, { kind: "approval" }>,
    key: string,
    signal: AbortSignal,
  ): Promise<void> {
    const view = deps.approvals.view(job.approvalId);
    // Decided, expired or gone since it was queued: there is nothing left to ask.
    if (view === undefined || view.status !== "pending" || view.overdue) return;
    const name = capText(toPlainText(view.toolName).replaceAll("\n", " "), MAX_TOOL_NAME_CHARS);
    const summary = capText(
      toPlainText(deps.redact(view.summary)).replaceAll("\n", " "),
      MAX_SUMMARY_CHARS,
    );
    const lines = [
      "Approval needed",
      `Tool: ${name}`,
      `Risk: ${view.risk}`,
      `Summary: ${summary}`,
      `Expires: ${view.expiresAt}`,
      ...(canApproveHere(view)
        ? []
        : ["Open the Anton web app to review the exact details and approve there."]),
    ];
    const keyboard = approvalKeyboard(view);
    await sendPieces(job.chatId, [lines.join("\n")], key, signal, keyboard);
  }

  async function deliverCallbackResult(
    job: Extract<OutboundJob, { kind: "callback_result" }>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await guarded(signal, () =>
        deps.api.answerCallbackQuery({
          callbackQueryId: job.callbackQueryId,
          text: CALLBACK_TEXTS[job.code],
          signal,
        }),
      );
    } catch {
      // Too old or already answered (HTTP 400) is common and harmless: the message is still
      // edited below and the job never dead-letters because of the toast.
    }
    if (!CLOSING_CALLBACK_CODES.has(job.code) || job.messageId === undefined) return;
    try {
      // Buttons are removed. A message that cannot be edited (too old, already edited) is fine.
      await guarded(signal, () =>
        deps.api.editMessageText({
          chatId: job.chatId,
          messageId: job.messageId as number,
          text: CALLBACK_TEXTS[job.code],
          signal,
        }),
      );
    } catch (error) {
      if (error instanceof TelegramDeliveryError && error.retryable) throw error;
    }
  }

  async function deliver(
    rawJob: unknown,
    key: string,
    signal: AbortSignal,
    attempt: number,
  ): Promise<void> {
    if (!deps.isActive()) {
      // Right after a restart the queue can run before the integration has started: wait a little.
      if (!deps.hasStarted() && attempt < START_GRACE_ATTEMPTS) {
        throw new TelegramDeliveryError("starting", true);
      }
      // Disabled or stopped: queued work is dropped (the job completes), the bot is quiet.
      return;
    }
    const parsed = outboundJobSchema.safeParse(rawJob);
    if (!parsed.success) throw new TelegramDeliveryError("invalid_job", false);
    const job = parsed.data;
    if (!deps.allowedChatIds.has(job.chatId)) {
      throw new TelegramDeliveryError("chat_not_allowed", false);
    }
    switch (job.kind) {
      case "reply":
        return sendPieces(job.chatId, [REPLY_TEXTS[job.code]], key, signal);
      case "notice":
        return sendPieces(
          job.chatId,
          [`${NOTICE_TEXTS[job.notificationKind]} (${job.notificationId})`],
          key,
          signal,
        );
      case "approval":
        return deliverApproval(job, key, signal);
      case "callback_result":
        return deliverCallbackResult(job, signal);
      case "answer": {
        const answer = deps.chat.readAnswer(job.runId);
        const pieces =
          answer.status === "text"
            ? answerPieces(answer.text)
            : answer.status === "empty"
              ? [EMPTY_ANSWER_TEXT]
              : answer.status === "failed"
                ? [REPLY_TEXTS.run_failed]
                : answer.status === "cancelled"
                  ? [REPLY_TEXTS.run_cancelled]
                  : answer.status === "interrupted"
                    ? [REPLY_TEXTS.run_interrupted]
                    : [MISSING_ANSWER_TEXT];
        return sendPieces(job.chatId, pieces, key, signal);
      }
    }
  }

  function resumeObservation(): void {
    const runId = deps.cursors.get(RUN_CURSOR);
    const chatId = deps.ownerChatIds[0];
    if (runId === undefined || chatId === undefined) return;
    observeRun(runId, chatId);
  }

  function stopObservation(): void {
    for (const stop of observers.values()) stop();
    observers.clear();
  }

  return { handleInbound, resumeObservation, stopObservation, onApprovalRequired, notify, deliver };
}
