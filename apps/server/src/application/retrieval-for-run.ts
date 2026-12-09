import type { RetrievedItem } from "@anton/agent-runtime";
import type {
  Conversation,
  NewRunSource,
  RetrievalItem,
  Retriever,
  StoredMessage,
} from "@anton/domain";

// Retrieval for one run (P4-08, ADR-0035). The retriever is a deterministic read of the index.
// This file decides WHETHER it runs and WHAT it is asked, and maps the result to context items.

/** The latest user message plus this many earlier ones feed the query. */
export const QUERY_EARLIER_USER_MESSAGES = 2;
/** Each user message contributes at most this many characters to the query text. */
const MAX_QUERY_PART_CHARS = 500;

export interface RetrievalSettings {
  readonly retriever: Retriever;
  /**
   * The server-wide default, read per run. A conversation's own setting wins over it. The
   * composition root decides what it means (an explicit switch, or "a vault or memories exist").
   */
  readonly isEnabledByDefault: () => boolean;
  /** Share of the context budget, in (0, 0.25]. */
  readonly budgetShare: number;
  readonly maxItems: number;
}

export interface RunRetrieval {
  /** True when the retriever ran. False: the context holds no retrieval text at all. */
  readonly searched: boolean;
  readonly items: readonly RetrievedItem[];
  /** What the loop's context may use, so the caller can record the sources it really injected. */
  readonly source: readonly RetrievalItem[];
}

export const NO_RETRIEVAL: RunRetrieval = { searched: false, items: [], source: [] };

/** A conversation's own choice wins. Null follows the default. */
export function isRetrievalActive(
  settings: RetrievalSettings | undefined,
  conversation: Conversation,
): settings is RetrievalSettings {
  if (settings === undefined) return false;
  return conversation.retrievalEnabled ?? settings.isEnabledByDefault();
}

function userText(row: StoredMessage): string {
  if (row.message.role !== "user") return "";
  return row.message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join(" ")
    .slice(0, MAX_QUERY_PART_CHARS);
}

/**
 * The query text: the latest user message first, then up to `QUERY_EARLIER_USER_MESSAGES` earlier
 * user messages. USER ROWS ONLY. Assistant rows (which may have been written from retrieved notes),
 * tool results and earlier retrieval blocks are never read, so retrieved content cannot steer the
 * next query. Failed user rows count: they are still what the user wrote.
 */
export function buildRetrievalQuery(history: readonly StoredMessage[]): string {
  const userRows = history.filter((row) => row.message.role === "user");
  const wanted = userRows.slice(-(QUERY_EARLIER_USER_MESSAGES + 1)).reverse();
  return wanted.map(userText).join(" ");
}

const TRUST_BY_LABEL = {
  "user-authored note": "user_note",
  "assistant-created note": "assistant_note",
  "stored memory": "stored_memory",
  "model-inferred memory": "inferred_memory",
} as const satisfies Record<RetrievalItem["trust"], string>;

function toContextItem(item: RetrievalItem): RetrievedItem {
  return {
    source: item.sourceType === "note" ? "obsidian" : "memory",
    trust: TRUST_BY_LABEL[item.trust],
    trustLabel: item.trust,
    ref: item.sourceRef,
    ...(item.title === undefined ? {} : { title: item.title }),
    ...(item.headingPath === undefined ? {} : { headingPath: item.headingPath }),
    timestamp: item.timestamp,
    text: item.text,
  };
}

export function retrieveForRun(
  settings: RetrievalSettings,
  history: readonly StoredMessage[],
): RunRetrieval {
  const found = settings.retriever.retrieve({
    queryText: buildRetrievalQuery(history),
    maxItems: settings.maxItems,
  });
  return { searched: true, items: found.map(toContextItem), source: found };
}

/** IDs and hashes only, of the items that really made it into the context (a prefix). */
export function toRunSources(retrieval: RunRetrieval, injected: number): NewRunSource[] {
  return retrieval.source.slice(0, injected).map((item) => ({
    sourceType: item.sourceType,
    sourceRef: item.sourceRef,
    chunkId: item.chunkId,
    contentHash: item.contentHash,
  }));
}
