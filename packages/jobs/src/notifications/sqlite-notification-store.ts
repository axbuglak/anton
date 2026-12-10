import { withTransaction, type SqliteDatabase } from "@anton/database";
import { NOTIFICATION_KINDS, NotificationError, type Notification } from "@anton/domain";
import { z } from "zod";
import type {
  NotificationDraft,
  NotificationPage,
  NotificationQuery,
  NotificationStore,
  RateLimit,
  RecordOutcome,
} from "./notification-store.js";

const isoSchema = z.string().refine((value) => new Date(value).toISOString() === value);

const rowSchema = z.object({
  seq: z.number().int(),
  id: z.string(),
  kind: z.enum(NOTIFICATION_KINDS),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  occurrences: z.number().int().min(1),
  created_at: isoSchema,
  updated_at: isoSchema,
  read_at: isoSchema.nullable(),
});

const COLUMNS = "seq, id, kind, title, body, link, occurrences, created_at, updated_at, read_at";

function toNotification(row: unknown): Notification {
  const parsed = rowSchema.safeParse(row);
  // A zod message would quote the stored value, so only the fixed error leaves.
  if (!parsed.success) throw new NotificationError("storage_failed");
  const r = parsed.data;
  return {
    id: r.id,
    seq: r.seq,
    kind: r.kind,
    title: r.title,
    body: r.body,
    link: r.link,
    occurrences: r.occurrences,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    readAt: r.read_at,
  };
}

/** Runs a database call and turns any failure into the fixed storage error (no SQL text leaks). */
function guarded<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof NotificationError) throw error;
    throw new NotificationError("storage_failed");
  }
}

export function createSqliteNotificationStore(database: SqliteDatabase): NotificationStore {
  const findOpen = database.prepare(
    `SELECT ${COLUMNS} FROM notifications WHERE fingerprint = ? AND read_at IS NULL`,
  );
  // A repeat moves the row to the top: its `seq` becomes the newest, so ordering and the paging
  // cursor stay one simple key. `seq` is a position, not an identity (the id is).
  const collapse = database.prepare(
    `UPDATE notifications SET occurrences = occurrences + 1, updated_at = ?,
       seq = (SELECT max(seq) FROM notifications) + 1 WHERE id = ?`,
  );
  const countRecent = database.prepare(
    "SELECT count(*) AS n FROM notifications WHERE kind = ? AND created_at >= ?",
  );
  const insert = database.prepare(
    `INSERT INTO notifications (id, kind, title, body, link, fingerprint, occurrences, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const byId = database.prepare(`SELECT ${COLUMNS} FROM notifications WHERE id = ?`);
  const markOne = database.prepare(
    "UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL",
  );
  const markAll = database.prepare("UPDATE notifications SET read_at = ? WHERE read_at IS NULL");
  const unread = database.prepare("SELECT count(*) AS n FROM notifications WHERE read_at IS NULL");
  const prune = database.prepare(
    "DELETE FROM notifications WHERE read_at IS NOT NULL AND read_at < ?",
  );

  function record(draft: NotificationDraft, limit: RateLimit): RecordOutcome {
    return withTransaction(database, (): RecordOutcome => {
      const open = findOpen.get(draft.fingerprint);
      if (open !== undefined) {
        const existing = toNotification(open);
        collapse.run(draft.now, existing.id);
        const bumped = byId.get(existing.id);
        if (bumped === undefined) throw new NotificationError("storage_failed");
        return { status: "collapsed", notification: toNotification(bumped) };
      }
      const recent = Number(countRecent.get(draft.kind, limit.sinceIso)?.["n"] ?? 0);
      if (recent >= limit.max) return { status: "rate_limited" };
      insert.run(
        draft.id,
        draft.kind,
        draft.title,
        draft.body,
        draft.link,
        draft.fingerprint,
        draft.now,
        draft.now,
      );
      const created = byId.get(draft.id);
      if (created === undefined) throw new NotificationError("storage_failed");
      return { status: "created", notification: toNotification(created) };
    });
  }

  function list(query: NotificationQuery): NotificationPage {
    const conditions: string[] = [];
    const params: (number | string)[] = [];
    if (query.unreadOnly === true) conditions.push("read_at IS NULL");
    if (query.beforeSeq !== undefined) {
      conditions.push("seq < ?");
      params.push(query.beforeSeq);
    }
    const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    const rows = database
      .prepare(`SELECT ${COLUMNS} FROM notifications ${where} ORDER BY seq DESC LIMIT ?`)
      .all(...params, query.limit + 1);
    return {
      items: rows.slice(0, query.limit).map(toNotification),
      hasMore: rows.length > query.limit,
    };
  }

  return {
    record: (draft, limit) => guarded(() => record(draft, limit)),
    list: (query) => guarded(() => list(query)),
    unreadCount: () => guarded(() => Number(unread.get()?.["n"] ?? 0)),
    markRead: (id, now) =>
      guarded(() => {
        markOne.run(now, id);
        const row = byId.get(id);
        return row === undefined ? null : toNotification(row);
      }),
    markAllRead: (now) => guarded(() => Number(markAll.run(now).changes)),
    pruneRead: (beforeIso) => guarded(() => Number(prune.run(beforeIso).changes)),
  };
}
