import { z } from "zod";
import type { InboundUpdate } from "./types.js";

// Parsing and the owner check for Telegram updates. Everything in an update is untrusted. Zod
// objects drop unknown keys, so only the fields read below survive parsing.

export const MAX_INBOUND_TEXT_CHARS = 4096;

const idSchema = z.number().int();
const userSchema = z.object({ id: idSchema });
const chatSchema = z.object({ id: idSchema, type: z.string().max(32) });

const messageSchema = z.object({
  message_id: idSchema,
  from: userSchema.optional(),
  chat: chatSchema,
  date: z.number().int().optional(),
  text: z.string().optional(),
  // Present on a forward: the text is somebody else's, so forwards are refused.
  forward_origin: z.unknown().optional(),
  forward_date: z.unknown().optional(),
});

const callbackSchema = z.object({
  id: z.string().min(1).max(200),
  from: userSchema,
  message: z.object({ message_id: idSchema, chat: chatSchema }).optional(),
  data: z.string().optional(),
});

const updateSchema = z.object({
  update_id: idSchema.min(0),
  message: messageSchema.optional(),
  callback_query: callbackSchema.optional(),
});

const parsedMessageSchema = z.object({
  kind: z.literal("message"),
  updateId: idSchema.min(0),
  senderId: idSchema.optional(),
  chatId: idSchema,
  chatType: z.string().max(32),
  text: z.string().optional(),
  forwarded: z.boolean(),
  /** Unix seconds Telegram stamped on the message. */
  date: z.number().int().optional(),
  /** Set by the poller: the message is older than the freshness window and is not run. */
  stale: z.boolean(),
});
const parsedCallbackSchema = z.object({
  kind: z.literal("callback"),
  updateId: idSchema.min(0),
  callbackId: z.string().min(1).max(200),
  senderId: idSchema,
  chatId: idSchema.optional(),
  chatType: z.string().max(32).optional(),
  messageId: idSchema.optional(),
  data: z.string().optional(),
});
const parsedOtherSchema = z.object({ kind: z.literal("other"), updateId: idSchema.min(0) });

/** The in-process payload of the `telegram.update` event (never stored by the dispatcher). */
export const parsedUpdateSchema = z.discriminatedUnion("kind", [
  parsedMessageSchema,
  parsedCallbackSchema,
  parsedOtherSchema,
]);
export type ParsedUpdate = z.infer<typeof parsedUpdateSchema>;

/** The update_id of a raw element when it has a usable one, else undefined (the element is unusable). */
export function rawUpdateId(raw: unknown): number | undefined {
  if (typeof raw !== "object" || raw === null || !("update_id" in raw)) return undefined;
  const parsed = idSchema.min(0).safeParse(raw.update_id);
  return parsed.success ? parsed.data : undefined;
}

/** Undefined for an element that is not a well-formed update. Never throws and never echoes content. */
export function parseUpdate(raw: unknown): ParsedUpdate | undefined {
  const parsed = updateSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const update = parsed.data;
  if (update.message !== undefined) {
    const message = update.message;
    return {
      kind: "message",
      updateId: update.update_id,
      senderId: message.from?.id,
      chatId: message.chat.id,
      chatType: message.chat.type,
      text: message.text,
      forwarded: message.forward_origin !== undefined || message.forward_date !== undefined,
      ...(message.date === undefined ? {} : { date: message.date }),
      stale: false,
    };
  }
  if (update.callback_query !== undefined) {
    const query = update.callback_query;
    return {
      kind: "callback",
      updateId: update.update_id,
      callbackId: query.id,
      senderId: query.from.id,
      chatId: query.message?.chat.id,
      chatType: query.message?.chat.type,
      messageId: query.message?.message_id,
      data: query.data,
    };
  }
  return { kind: "other", updateId: update.update_id };
}

export interface OwnerAllowlist {
  readonly userIds: ReadonlySet<number>;
  readonly chatIds: ReadonlySet<number>;
}

export const REJECTION_REASONS = [
  "user_not_allowed",
  "chat_not_allowed",
  "chat_not_private",
  "sender_unknown",
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export type Authorization =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: RejectionReason;
      readonly senderId: number | undefined;
    };

/**
 * The owner check: ONLY the allowlisted user, in an allowlisted PRIVATE chat whose id equals the
 * user id, passes. A group, supergroup or channel is refused even when its id is listed.
 */
export function authorize(
  update: Exclude<ParsedUpdate, { kind: "other" }>,
  allow: OwnerAllowlist,
): Authorization {
  const senderId = update.senderId;
  const reject = (reason: RejectionReason): Authorization => ({ ok: false, reason, senderId });
  if (senderId === undefined) return reject("sender_unknown");
  if (!allow.userIds.has(senderId)) return reject("user_not_allowed");
  if (update.chatId === undefined || update.chatType === undefined) {
    return reject("chat_not_allowed");
  }
  if (update.chatType !== "private") return reject("chat_not_private");
  if (!allow.chatIds.has(update.chatId) || update.chatId !== senderId) {
    return reject("chat_not_allowed");
  }
  return { ok: true };
}

/** The shape the service handles. Over-long text is dropped here and only flagged. */
export function toInboundUpdate(
  update: Exclude<ParsedUpdate, { kind: "other" }>,
): InboundUpdate | undefined {
  if (update.kind === "message") {
    const tooLong = update.text !== undefined && update.text.length > MAX_INBOUND_TEXT_CHARS;
    return {
      kind: "message",
      updateId: update.updateId,
      chatId: update.chatId,
      ...(update.text === undefined || tooLong ? {} : { text: update.text }),
      tooLong,
      forwarded: update.forwarded,
      stale: update.stale,
    };
  }
  if (update.chatId === undefined || !/^[A-Za-z0-9_-]{1,100}$/.test(update.callbackId)) {
    return undefined;
  }
  return {
    kind: "callback",
    updateId: update.updateId,
    chatId: update.chatId,
    callbackId: update.callbackId,
    ...(update.messageId === undefined ? {} : { messageId: update.messageId }),
    ...(update.data === undefined || update.data.length > 64 ? {} : { data: update.data }),
  };
}
