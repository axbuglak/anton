import { RepositoryError } from "./repository-errors.js";

export interface Conversation {
  readonly id: string;
  readonly title: string;
  /** UTC ISO string. */
  readonly createdAt: string;
  /** UTC ISO string of the last message activity, not of renames or archiving. */
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  /**
   * Retrieval into context (P4-08): null follows the server default, false turns it off for this
   * conversation, true allows it. Only the user (HTTP API) changes it, never the model.
   */
  readonly retrievalEnabled: boolean | null;
}

export interface NewConversation {
  readonly title?: string;
}

/** Fields `ConversationRepository.update` can change. Absent means "leave as is". */
export interface ConversationPatch {
  readonly title?: string;
  readonly archived?: boolean;
  /** null resets to the server default. */
  readonly retrievalEnabled?: boolean | null;
}

export const DEFAULT_CONVERSATION_TITLE = "New conversation";
export const MAX_TITLE_LENGTH = 200;

// Control characters and the Unicode line and paragraph separators (U+2028, U+2029) would break
// single-line lists and logs, and a lone surrogate is not valid text: SQLite
// would store it as U+FFFD and the title would not round trip.
const FORBIDDEN_TITLE_CHARACTERS =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u001F\u007F\u2028\u2029]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// `raw` is `unknown` because callers cross a JS boundary: a non-string must be
// a typed error, not a TypeError. The length counts UTF-16 units (`String.length`)
// on purpose: it is the one length every runtime computes the same way.
export function normalizeTitle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RepositoryError("invalid_title");
  }
  const title = raw.trim();
  if (
    title.length < 1 ||
    title.length > MAX_TITLE_LENGTH ||
    FORBIDDEN_TITLE_CHARACTERS.test(title)
  ) {
    throw new RepositoryError("invalid_title");
  }
  return title;
}
