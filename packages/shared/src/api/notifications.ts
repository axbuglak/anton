import { z } from "zod";
import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_LINK_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  NOTIFICATION_KINDS,
} from "@anton/domain";

// Notifications over HTTP (P7-05, ADR-0054). Title and body are short, capped, server-written
// text built from ids and labels, but they are still shown as plain text: never HTML or Markdown.
// `link` is an in-app path, never an absolute URL.

export const MAX_NOTIFICATION_LIST_LIMIT = 100;
export const DEFAULT_NOTIFICATION_LIST_LIMIT = 30;

const NOTIFICATION_ID_PATTERN = /^ntf_[A-Za-z0-9]{1,64}$/;
export const notificationIdSchema = z.string().regex(NOTIFICATION_ID_PATTERN);

export const notificationDtoSchema = z.strictObject({
  id: notificationIdSchema,
  /** Insertion order. The list cursor: ask for `before` this value to get older ones. */
  seq: z.number().int().min(1),
  kind: z.enum(NOTIFICATION_KINDS),
  title: z.string().max(MAX_NOTIFICATION_TITLE_CHARS * 2),
  body: z.string().max(MAX_NOTIFICATION_BODY_CHARS * 2),
  link: z.string().max(MAX_NOTIFICATION_LINK_CHARS).nullable(),
  /** How many identical notifications this one stands for. */
  occurrences: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  read: z.boolean(),
});
export type NotificationDto = z.infer<typeof notificationDtoSchema>;

export const notificationListSchema = z.strictObject({
  items: z.array(notificationDtoSchema),
  /** The unread total, independent of the filter and the page. */
  unreadCount: z.number().int().min(0),
  hasMore: z.boolean(),
});
export type NotificationList = z.infer<typeof notificationListSchema>;

export const notificationListQuerySchema = z.strictObject({
  unread: z.enum(["true", "false"]).optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_NOTIFICATION_LIST_LIMIT))
    .optional(),
  before: z
    .string()
    .regex(/^\d{1,15}$/)
    .transform(Number)
    .pipe(z.number().int().min(1))
    .optional(),
});
export type NotificationListQuery = z.input<typeof notificationListQuerySchema>;

export const notificationParamsSchema = z.strictObject({ id: notificationIdSchema });

export const markAllReadResponseSchema = z.strictObject({
  updated: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
});
export type MarkAllReadResponse = z.infer<typeof markAllReadResponseSchema>;

export const markReadResponseSchema = z.strictObject({
  notification: notificationDtoSchema,
  unreadCount: z.number().int().min(0),
});
export type MarkReadResponse = z.infer<typeof markReadResponseSchema>;

/** One SSE frame of the notification stream. `change` tells a new record from a repeat. */
export const notificationStreamEventSchema = z.strictObject({
  change: z.enum(["created", "updated"]),
  notification: notificationDtoSchema,
  unreadCount: z.number().int().min(0),
});
export type NotificationStreamEvent = z.infer<typeof notificationStreamEventSchema>;
