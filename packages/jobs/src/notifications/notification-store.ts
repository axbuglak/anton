import type { Notification, NotificationKind } from "@anton/domain";

/** What a new notification needs before the store decides between creating and collapsing. */
export interface NotificationDraft {
  readonly id: string;
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body: string;
  readonly link: string | null;
  /** SHA-256 of kind, title, body and link: the key identical notifications collapse on. */
  readonly fingerprint: string;
  readonly now: string;
}

export interface RateLimit {
  /** New rows of one kind allowed since `sinceIso`. */
  readonly max: number;
  readonly sinceIso: string;
}

export type RecordOutcome =
  | { readonly status: "created"; readonly notification: Notification }
  | { readonly status: "collapsed"; readonly notification: Notification }
  | { readonly status: "rate_limited" };

export interface NotificationQuery {
  readonly unreadOnly?: boolean;
  readonly limit: number;
  /** Rows with a smaller `seq` only: the page after the one whose last `seq` this is. */
  readonly beforeSeq?: number;
}

export interface NotificationPage {
  readonly items: readonly Notification[];
  readonly hasMore: boolean;
}

/** Storage port. Every method is synchronous and throws `NotificationError` when storage fails. */
export interface NotificationStore {
  /**
   * One transaction: an unread identical row gets its count raised (it never counts against the
   * limit), otherwise the limit is checked and a row is inserted.
   */
  record(draft: NotificationDraft, limit: RateLimit): RecordOutcome;
  list(query: NotificationQuery): NotificationPage;
  unreadCount(): number;
  /** Idempotent. Null when the id is unknown. */
  markRead(id: string, now: string): Notification | null;
  /** Returns how many rows changed. */
  markAllRead(now: string): number;
  /** Deletes read rows read before `beforeIso`. Unread rows are never deleted. */
  pruneRead(beforeIso: string): number;
}
