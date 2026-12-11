import { SESSION_IDLE_TIMEOUT_MS, withTransaction, type SqliteDatabase } from "@anton/database";
import type { Clock, IdGenerator } from "@anton/domain";
import { z } from "zod";

export const MAX_PUSH_SUBSCRIPTIONS = 10;
/** A safety net across all sessions. */
export const MAX_PUSH_SUBSCRIPTIONS_TOTAL = 50;

export interface PushSubscriptionRecord {
  readonly id: string;
  /** Null only without auth (`localhost-dev`). */
  readonly sessionId: string | null;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly createdAt: string;
  readonly lastSuccessAt: string | null;
}

export interface NewPushSubscription {
  readonly sessionId: string | null;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export type AddSubscriptionOutcome =
  | { readonly status: "created" | "updated"; readonly record: PushSubscriptionRecord }
  | { readonly status: "limit_reached" }
  | { readonly status: "in_use" };

export interface PushSubscriptionStore {
  /** The same endpoint again refreshes its keys and owner and does not count against the cap. */
  add(input: NewPushSubscription): AddSubscriptionOutcome;
  get(id: string): PushSubscriptionRecord | null;
  /** Only the owner session may remove it (a null owner matches a null session). */
  remove(id: string): boolean;
  /** Subscriptions whose session is still active (or that have none). */
  listActive(): readonly PushSubscriptionRecord[];
  /** Deletes subscriptions of expired or idle sessions. Revoked ones are removed by a trigger. */
  pruneInactive(): number;
  markSuccess(id: string): void;
}

const rowSchema = z.object({
  id: z.string(),
  session_id: z.string().nullable(),
  endpoint: z.string(),
  p256dh: z.string(),
  auth: z.string(),
  created_at: z.string(),
  last_success_at: z.string().nullable(),
});

const COLUMNS = "id, session_id, endpoint, p256dh, auth, created_at, last_success_at";

function toRecord(row: unknown): PushSubscriptionRecord {
  const parsed = rowSchema.parse(row);
  return {
    id: parsed.id,
    sessionId: parsed.session_id,
    endpoint: parsed.endpoint,
    p256dh: parsed.p256dh,
    auth: parsed.auth,
    createdAt: parsed.created_at,
    lastSuccessAt: parsed.last_success_at,
  };
}

export function createSqlitePushSubscriptionStore(
  database: SqliteDatabase,
  deps: {
    readonly clock: Clock;
    readonly ids: IdGenerator;
    readonly max?: number;
    readonly maxTotal?: number;
  },
): PushSubscriptionStore {
  const max = deps.max ?? MAX_PUSH_SUBSCRIPTIONS;
  const maxTotal = deps.maxTotal ?? MAX_PUSH_SUBSCRIPTIONS_TOTAL;
  const now = (): string => deps.clock.now().toISOString();
  const idleCutoff = (): string =>
    new Date(deps.clock.now().getTime() - SESSION_IDLE_TIMEOUT_MS).toISOString();
  const activeSession = `(session_id IS NULL OR EXISTS (
      SELECT 1 FROM auth_sessions s WHERE s.id = push_subscriptions.session_id
        AND s.revoked_at IS NULL AND s.expires_at > ? AND s.last_seen_at > ?))`;
  const findByEndpoint = database.prepare(
    `SELECT ${COLUMNS} FROM push_subscriptions WHERE endpoint = ?`,
  );
  const findById = database.prepare(`SELECT ${COLUMNS} FROM push_subscriptions WHERE id = ?`);
  const countAll = database.prepare("SELECT count(*) AS n FROM push_subscriptions");
  const countBySession = database.prepare(
    "SELECT count(*) AS n FROM push_subscriptions WHERE session_id IS ?",
  );
  const sessionActive = database.prepare(
    `SELECT 1 AS ok FROM auth_sessions WHERE id = ? AND revoked_at IS NULL
       AND expires_at > ? AND last_seen_at > ?`,
  );
  const insert = database.prepare(
    `INSERT INTO push_subscriptions (id, session_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const update = database.prepare(
    "UPDATE push_subscriptions SET session_id = ?, p256dh = ?, auth = ? WHERE id = ?",
  );
  const listAll = database.prepare(
    `SELECT ${COLUMNS} FROM push_subscriptions WHERE ${activeSession} ORDER BY created_at, id`,
  );
  const pruneRows = database.prepare(`DELETE FROM push_subscriptions WHERE NOT ${activeSession}`);
  const removeRow = database.prepare("DELETE FROM push_subscriptions WHERE id = ?");
  const mark = database.prepare("UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?");

  return {
    add(input) {
      return withTransaction(database, (): AddSubscriptionOutcome => {
        const existing = findByEndpoint.get(input.endpoint);
        if (existing !== undefined) {
          const record = toRecord(existing);
          // Another session's device is never taken over, unless its owner has ended.
          if (
            record.sessionId !== input.sessionId &&
            record.sessionId !== null &&
            sessionActive.get(record.sessionId, now(), idleCutoff()) !== undefined
          ) {
            return { status: "in_use" };
          }
          update.run(input.sessionId, input.p256dh, input.auth, record.id);
          return {
            status: "updated",
            record: {
              ...record,
              sessionId: input.sessionId,
              p256dh: input.p256dh,
              auth: input.auth,
            },
          };
        }
        const count = z.object({ n: z.number() });
        if (count.parse(countAll.get()).n >= maxTotal) return { status: "limit_reached" };
        if (count.parse(countBySession.get(input.sessionId)).n >= max) {
          return { status: "limit_reached" };
        }
        const id = deps.ids.next("psb");
        const createdAt = now();
        insert.run(id, input.sessionId, input.endpoint, input.p256dh, input.auth, createdAt);
        return {
          status: "created",
          record: {
            id,
            sessionId: input.sessionId,
            endpoint: input.endpoint,
            p256dh: input.p256dh,
            auth: input.auth,
            createdAt,
            lastSuccessAt: null,
          },
        };
      });
    },
    get(id) {
      const row = findById.get(id);
      return row === undefined ? null : toRecord(row);
    },
    remove: (id) => Number(removeRow.run(id).changes) === 1,
    listActive: () => listAll.all(now(), idleCutoff()).map(toRecord),
    pruneInactive: () => Number(pruneRows.run(now(), idleCutoff()).changes),
    markSuccess(id) {
      mark.run(now(), id);
    },
  };
}
