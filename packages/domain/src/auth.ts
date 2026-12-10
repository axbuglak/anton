/**
 * Client authentication (P5-06, ADR-0042). Single user: one owner, many sessions. The domain holds
 * only the vocabulary and the storage port. Tokens never appear here: the store sees SHA-256
 * hashes of high-entropy random tokens, never the tokens themselves.
 */

/** `web` is a cookie session. `bearer` is for non-browser clients. */
export const SESSION_KINDS = ["web", "bearer"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

export const MAX_SESSION_LABEL_LENGTH = 60;

/** A session as clients may see it. Never carries the token or its hash. */
export interface AuthSession {
  /** `ses_` plus a ULID. */
  readonly id: string;
  readonly kind: SessionKind;
  readonly label: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
}

export interface NewSession {
  /** Lowercase hex SHA-256 of the token. */
  readonly tokenHash: string;
  readonly kind: SessionKind;
  readonly label: string;
  /** UTC ISO. The absolute end of the session. */
  readonly expiresAt: string;
}

export type PairOutcome =
  | { readonly outcome: "paired"; readonly session: AuthSession }
  /** Wrong, expired, used or absent token, or an owner already exists. One outcome on purpose. */
  | { readonly outcome: "refused" };

export interface AuthStore {
  hasOwner(): boolean;
  /**
   * At least one WEB session is not revoked, expired or idle. Bearer sessions never count: a
   * leaked bearer token must not keep pairing closed (ADR-0042).
   */
  hasActiveWebSession(): boolean;
  /**
   * Replaces any earlier setup token. False (and nothing stored) while a session is active, so
   * pairing cannot be reopened on a server in use. With no active session (first start, or every
   * session ended) a restart issues a new one: console access is the operator's proof.
   */
  issueSetupToken(input: { readonly tokenHash: string; readonly expiresAt: string }): boolean;
  /**
   * One transaction: compare in constant time, consume the token (compare-and-set), create the
   * owner and the first session, revoke any bearer session (a fresh pairing resets trust), and audit. Two concurrent attempts cannot both succeed.
   */
  pair(input: {
    readonly presentedHash: string;
    readonly session: NewSession;
  }): PairOutcome;
  createSession(session: NewSession): AuthSession;
  /** Not revoked, not past its absolute expiry and not idle for too long. Else null. */
  findActiveSession(tokenHash: string, kind: SessionKind): AuthSession | null;
  /** Updates `lastSeenAt`, at most once per touch interval. */
  touch(sessionId: string): void;
  /** Active sessions, newest first. */
  listActive(): readonly AuthSession[];
  /** The revoked session, or null when it was not active. */
  revoke(sessionId: string): AuthSession | null;
  /** Recovery: revokes every session. Console access is the proof. Returns how many. */
  revokeAll(): number;
  /** Removes sessions that ended long ago. Returns how many. */
  pruneEnded(): number;
}
