import type { OutgoingHttpHeaders } from "node:http";
import { RepositoryError, type Notification } from "@anton/domain";
import type { InAppChannel, NotificationService } from "@anton/jobs";
import {
  DEFAULT_NOTIFICATION_LIST_LIMIT,
  notificationListQuerySchema,
  notificationParamsSchema,
} from "@anton/shared";
import type {
  MarkAllReadResponse,
  MarkReadResponse,
  NotificationDto,
  NotificationList,
  NotificationStreamEvent,
} from "@anton/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import { REQUEST_ID_HEADER } from "../app/request-id.js";
import { formatSseComment, formatSseRetry } from "../sse/format-sse.js";
import type { IntervalScheduler } from "../sse/interval-scheduler.js";
import type { SseConnectionRegistry } from "../sse/sse-connection-registry.js";
import {
  HEARTBEAT_INTERVAL_MS,
  MAX_BLOCKED_HEARTBEAT_TICKS,
  MAX_PENDING_WRITE_BYTES,
  SSE_RETRY_MS,
} from "../sse/sse-constants.js";
import { createSseWriter } from "../sse/sse-writer.js";
import { parseParams, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const NOTIFICATIONS_PATH = "/api/v1/notifications";
const NOTIFICATION_PATH = `${NOTIFICATIONS_PATH}/:id`;
const GET_ONLY = { exposeHeadRoute: false } as const;
const HEARTBEAT_COMMENT = "ping";

export interface NotificationApiDeps {
  readonly service: NotificationService;
  readonly inApp: InAppChannel;
  readonly sse: {
    readonly registry: SseConnectionRegistry;
    readonly scheduleInterval: IntervalScheduler;
  };
}

export function toNotificationDto(notification: Notification): NotificationDto {
  return {
    id: notification.id,
    seq: notification.seq,
    kind: notification.kind,
    title: notification.title,
    body: notification.body,
    link: notification.link,
    occurrences: notification.occurrences,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
    read: notification.readAt !== null,
  };
}

/** One frame. The JSON has no raw line break, so the text of a notification cannot forge a field. */
function formatNotificationFrame(event: NotificationStreamEvent): string {
  const json = JSON.stringify(event)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `event: notification\ndata: ${json}\n\n`;
}

/**
 * Owns GET /api/v1/notifications (newest first, `unread`, `limit`, `before`), POST
 * /api/v1/notifications/read-all, POST /api/v1/notifications/:id/read, and the live stream
 * GET /api/v1/notifications/stream (ADR-0054). There is no route that creates, edits or deletes
 * a notification: only the application does. The stream is live only (no replay): a client lists
 * first and again after a reconnect.
 */
export function registerNotificationRoutes(app: FastifyInstance, deps: NotificationApiDeps): void {
  const { service } = deps;

  app.get(NOTIFICATIONS_PATH, GET_ONLY, async (request, reply) => {
    const query = parseQuery(notificationListQuerySchema, request.query);
    const page = service.list({
      limit: query.limit ?? DEFAULT_NOTIFICATION_LIST_LIMIT,
      unreadOnly: query.unread === "true",
      ...(query.before === undefined ? {} : { beforeSeq: query.before }),
    });
    const body: NotificationList = {
      items: page.items.map(toNotificationDto),
      unreadCount: service.unreadCount(),
      hasMore: page.hasMore,
    };
    return reply.status(HTTP_OK).send(body);
  });

  // Registered before `:id` routes. `read-all` is not a valid id, so there is no ambiguity.
  app.post(`${NOTIFICATIONS_PATH}/read-all`, async (_request, reply) => {
    const updated = service.markAllRead();
    const body: MarkAllReadResponse = { updated, unreadCount: service.unreadCount() };
    return reply.status(HTTP_OK).send(body);
  });

  app.post(`${NOTIFICATION_PATH}/read`, async (request, reply) => {
    const { id } = parseParams(notificationParamsSchema, request.params);
    const notification = service.markRead(id);
    if (notification === null) throw new RepositoryError("notification_not_found", id);
    const body: MarkReadResponse = {
      notification: toNotificationDto(notification),
      unreadCount: service.unreadCount(),
    };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(`${NOTIFICATIONS_PATH}/stream`, GET_ONLY, async (request, reply) => {
    await streamNotifications(request, reply, deps);
    return reply;
  });
}

function definedHeaders(
  headers: Record<string, string | number | string[] | undefined>,
): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
}

/**
 * Same discipline as the run stream (ADR-0014): one slot in the shared connection registry, a
 * bounded write queue, a heartbeat, and a client that stops reading is dropped. Resolves when the
 * response has closed.
 */
async function streamNotifications(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: NotificationApiDeps,
): Promise<void> {
  if (reply.raw.destroyed || reply.raw.writableEnded) return;
  const raw = reply.raw;
  let closeStream = (): void => undefined;
  const slot = deps.sse.registry.tryAcquire(() => {
    closeStream();
  });
  if (slot === null) {
    sendErrorResponse(reply, request, 503, "sse_capacity", "Too many open event streams");
    return;
  }

  const writer = createSseWriter(raw, MAX_PENDING_WRITE_BYTES);
  const closed = new Promise<void>((resolve) => raw.once("close", resolve));
  let released = false;
  let blockedTicks = 0;
  let cancelHeartbeat = (): void => undefined;
  let unsubscribe = (): void => undefined;

  const release = (): void => {
    if (released) return;
    released = true;
    unsubscribe();
    cancelHeartbeat();
    slot.release();
  };
  raw.on("close", release);
  raw.on("error", release);

  closeStream = () => {
    if (writer.isBlocked) {
      raw.destroy();
      release();
    } else {
      writer.end();
    }
  };

  try {
    reply.hijack();
    raw.writeHead(HTTP_OK, {
      ...definedHeaders(reply.getHeaders()),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      [REQUEST_ID_HEADER]: request.id,
    });
    raw.socket?.setNoDelay(true);
    raw.socket?.setTimeout(0);
    raw.flushHeaders();
    writer.write(formatSseRetry(SSE_RETRY_MS));
    // Subscribed after the head, so a notification that arrives in between is not lost.
    unsubscribe = deps.inApp.subscribe(({ notification, change }) => {
      if (released) return;
      try {
        writer.write(
          formatNotificationFrame({
            change,
            notification: toNotificationDto(notification),
            unreadCount: deps.service.unreadCount(),
          }),
        );
      } catch {
        raw.destroy();
        release();
      }
    });
    cancelHeartbeat = deps.sse.scheduleInterval(() => {
      if (released) return;
      if (writer.isBlocked) {
        blockedTicks += 1;
        if (blockedTicks >= MAX_BLOCKED_HEARTBEAT_TICKS) {
          raw.destroy();
          release();
        }
        return;
      }
      blockedTicks = 0;
      writer.write(formatSseComment(HEARTBEAT_COMMENT));
    }, HEARTBEAT_INTERVAL_MS);
  } catch {
    raw.destroy();
    release();
  }
  await closed;
}
