import { timingSafeEqual } from "node:crypto";
import {
  MAX_SESSION_LABEL_LENGTH,
  SESSION_KINDS,
  type AuditSink,
  type AuthSession,
  type AuthStore,
  type Clock,
  type IdGenerator,
  type NewSession,
  type PairOutcome,
  type SessionKind,
} from "@anton/domain";
import { z } from "zod";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction, withinTransaction } from "../with-transaction.js";
import { isoUtcTimestampSchema, readColumn, type SqlRow } from "../chat/row-columns.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
/** No session may be created to last longer than this, whatever the caller asks. */
export const MAX_SESSION_LIFETIME_MS = 31 * MS_PER_DAY;

/** A session unused for this long ends, even before its absolute expiry. */
export const SESSION_IDLE_TIMEOUT_MS = 7 * MS_PER_DAY;
/** `last_seen_at` is written at most this often, so a busy client does not write per request. */
export const SESSION_TOUCH_INTERVAL_MS = 5 * MS_PER_MINUTE;
/** Ended sessions are kept this long for the list of recent activity, then removed. */
const ENDED_SESSION_KEEP_MS = 30 * MS_PER_DAY;

export interface SqliteAuthStoreDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Fail closed: a failed audit write rolls the change back. */
  readonly audit?: AuditSink;
  readonly idleTimeoutMs?: number;
  readonly touchIntervalMs?: number;
}

const COLUMNS = "id, kind, label, created_at, last_seen_at, expires_at";

function mapSession(row: SqlRow): AuthSession {
  return {
    id: readColumn(row, "id", z.string()),
    kind: readColumn(row, "kind", z.enum(SESSION_KINDS)),
    label: readColumn(row, "label", z.string()),
    createdAt: readColumn(row, "created_at", isoUtcTimestampSchema),
    lastSeenAt: readColumn(row, "last_seen_at", isoUtcTimestampSchema),
    expiresAt: readColumn(row, "expires_at", isoUtcTimestampSchema),
  };
}

function hashesEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The SQLite auth store (ADR-0042). Only SHA-256 hashes of random tokens are stored. Pairing is a
 * single IMMEDIATE transaction, so two concurrent attempts serialize and only the first can win.
 */
export function createSqliteAuthStore(db: SqliteDatabase, deps: SqliteAuthStoreDeps): AuthStore {
  const idleMs = deps.idleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS;
  const touchMs = deps.touchIntervalMs ?? SESSION_TOUCH_INTERVAL_MS;
  const now = (): string => deps.clock.now().toISOString();

  const ownerExists = db.prepare("SELECT 1 AS present FROM auth_owner WHERE id = 1");
  const anyActive = db.prepare(
    `SELECT 1 AS present FROM auth_sessions
     WHERE kind = 'web' AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ? LIMIT 1`,
  );
  const deleteToken = db.prepare("DELETE FROM auth_setup_token WHERE id = 1");
  const insertToken = db.prepare(
    "INSERT INTO auth_setup_token (id, token_hash, created_at, expires_at) VALUES (1, ?, ?, ?)",
  );
  const readToken = db.prepare("SELECT token_hash, expires_at FROM auth_setup_token WHERE id = 1");
  // Compare-and-set: deleting the row is the consumption, and only one statement can delete it.
  const consumeToken = db.prepare("DELETE FROM auth_setup_token WHERE id = 1 AND token_hash = ?");
  const insertOwner = db.prepare("INSERT OR IGNORE INTO auth_owner (id, created_at) VALUES (1, ?)");
  const insertSession = db.prepare(
    `INSERT INTO auth_sessions (id, token_hash, kind, label, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const findByHash = db.prepare(
    `SELECT ${COLUMNS}, token_hash FROM auth_sessions
     WHERE token_hash = ? AND kind = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?`,
  );
  const touchSession = db.prepare(
    "UPDATE auth_sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL AND last_seen_at < ?",
  );
  const listActiveRows = db.prepare(
    `SELECT ${COLUMNS} FROM auth_sessions
     WHERE revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?
     ORDER BY created_at DESC, id DESC`,
  );
  const revokeRow = db.prepare(
    `UPDATE auth_sessions SET revoked_at = ?
     WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?
     RETURNING ${COLUMNS}`,
  );
  const revokeBearers = db.prepare(
    `UPDATE auth_sessions SET revoked_at = ?
     WHERE kind = 'bearer' AND revoked_at IS NULL RETURNING id, kind`,
  );
  const revokeEvery = db.prepare(
    "UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL RETURNING id, kind",
  );
  const pruneRows = db.prepare(
    "DELETE FROM auth_sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?",
  );

  function assertNewSession(session: NewSession): void {
    // The caller computes the expiry: bound it here so a bug cannot mint an endless session.
    const expiresMs = Date.parse(session.expiresAt);
    const nowMs = deps.clock.now().getTime();
    if (!(expiresMs > nowMs && expiresMs <= nowMs + MAX_SESSION_LIFETIME_MS)) {
      throw new Error("invalid session");
    }
    const kindOk = SESSION_KINDS.includes(session.kind);
    const labelOk = session.label.length <= MAX_SESSION_LABEL_LENGTH;
    if (!kindOk || !labelOk || !/^[0-9a-f]{64}$/.test(session.tokenHash)) {
      throw new Error("invalid session");
    }
  }

  function idleCutoff(): string {
    return new Date(deps.clock.now().getTime() - idleMs).toISOString();
  }

  function insertNew(session: NewSession, at: string): AuthSession {
    assertNewSession(session);
    const id = deps.ids.next("ses");
    insertSession.run(
      id,
      session.tokenHash,
      session.kind,
      session.label,
      at,
      at,
      session.expiresAt,
    );
    return {
      id,
      kind: session.kind,
      label: session.label,
      createdAt: at,
      lastSeenAt: at,
      expiresAt: session.expiresAt,
    };
  }

  function audit(
    type: "auth.paired" | "auth.session_created" | "auth.session_revoked",
    sessionId: string,
    kind: SessionKind,
    actor: "user" | "system" = "user",
  ): void {
    deps.audit?.record({
      type,
      actor,
      resourceType: "session",
      resourceId: sessionId,
      metadata: { kind },
    });
  }

  return {
    hasOwner: () => ownerExists.get() !== undefined,

    hasActiveWebSession: () => anyActive.get(now(), idleCutoff()) !== undefined,

    issueSetupToken({ tokenHash, expiresAt }) {
      return withTransaction(db, () => {
        // Pairing stays closed while any session is active.
        if (anyActive.get(now(), idleCutoff()) !== undefined) return false;
        deleteToken.run();
        insertToken.run(tokenHash, now(), expiresAt);
        return true;
      });
    },

    pair({ presentedHash, session }): PairOutcome {
      return withTransaction(db, () => {
        const at = now();
        const row = readToken.get();
        // Compared even when no row exists, against a fixed zero string, so timing does not
        // tell "no token" from "wrong token".
        const stored = row === undefined ? "0".repeat(64) : String(row["token_hash"]);
        const equal = hashesEqual(stored, presentedHash);
        const live = row !== undefined && String(row["expires_at"]) > at;
        if (!equal || !live || anyActive.get(at, idleCutoff()) !== undefined) {
          return { outcome: "refused" };
        }
        // The CAS: if another transaction consumed it, nothing is deleted. IMMEDIATE already
        // serializes, this is the second line of defence.
        if (Number(consumeToken.run(stored).changes) !== 1) return { outcome: "refused" };
        insertOwner.run(at);
        const created = insertNew(session, at);
        audit("auth.paired", created.id, created.kind);
        // A fresh pairing resets trust: bearer sessions made under the old owner end now.
        for (const row of revokeBearers.all(at)) {
          audit("auth.session_revoked", String(row["id"]), "bearer");
        }
        return { outcome: "paired", session: created };
      });
    },

    createSession(session) {
      const run = (): AuthSession => {
        const created = insertNew(session, now());
        audit("auth.session_created", created.id, created.kind);
        return created;
      };
      return db.isTransaction ? withinTransaction(db, run) : withTransaction(db, run);
    },

    findActiveSession(tokenHash, kind) {
      const row = findByHash.get(tokenHash, kind, now(), idleCutoff());
      return row === undefined ? null : mapSession(row);
    },

    touch(sessionId) {
      const threshold = new Date(deps.clock.now().getTime() - touchMs).toISOString();
      touchSession.run(now(), sessionId, threshold);
    },

    listActive() {
      return listActiveRows.all(now(), idleCutoff()).map(mapSession);
    },

    revoke(sessionId) {
      return withTransaction(db, () => {
        const row = revokeRow.get(now(), sessionId, now(), idleCutoff());
        if (row === undefined) return null;
        const revoked = mapSession(row);
        audit("auth.session_revoked", revoked.id, revoked.kind);
        return revoked;
      });
    },

    revokeAll() {
      return withTransaction(db, () => {
        const rows = revokeEvery.all(now());
        for (const row of rows) {
          audit(
            "auth.session_revoked",
            String(row["id"]),
            row["kind"] === "web" ? "web" : "bearer",
            "system",
          );
        }
        return rows.length;
      });
    },

    pruneEnded() {
      const cutoff = new Date(deps.clock.now().getTime() - ENDED_SESSION_KEEP_MS).toISOString();
      return Number(pruneRows.run(cutoff, cutoff).changes);
    },
  };
}
