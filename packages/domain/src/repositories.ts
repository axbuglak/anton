import type { Conversation, ConversationPatch, NewConversation } from "./conversation.js";
import type { AuditSink } from "./audit.js";
import type { ApprovalRepository } from "./approval-repository.js";
import type { Page, PageRequest } from "./pagination.js";
import type { Clock, IdGenerator } from "./ports.js";
import type { RunRepository } from "./run-repository.js";
import type { ToolExecutionRepository } from "./tool-execution-repository.js";
import type {
  NewMessage,
  StatusChange,
  StatusTransitionResult,
  StoredMessage,
} from "./stored-message.js";

// The interfaces are synchronous because SQLite access and `withTransaction`
// are synchronous. An async signature would promise concurrency the store lacks.

export interface ConversationRepository {
  create(input: NewConversation): Conversation;
  /** Includes archived conversations. */
  get(id: string): Conversation | null;
  /** Non-archived only, `updatedAt` DESC then `id` DESC. */
  list(request: PageRequest): Page<Conversation>;
  /** Throws `invalid_title` or `conversation_not_found`. Does not change `updatedAt`. */
  rename(id: string, title: string): Conversation;
  /** Idempotent: `true` keeps an existing `archivedAt`, `false` sets null. Does not change `updatedAt`. */
  setArchived(id: string, archived: boolean): Conversation;
  /**
   * All or nothing: the title is validated first (`invalid_title`, then `conversation_not_found`),
   * and either every given field is applied or none is. Archiving is idempotent like
   * `setArchived`. An empty patch returns the current conversation. Does not change `updatedAt`.
   */
  update(id: string, patch: ConversationPatch): Conversation;
}

// `updatedAt` means last message activity: `append` raises it (never lowers it, even
// if the clock moves backwards), while rename,
// archive and `transitionStatus` do not, so the list order is not reshuffled by housekeeping.
// Archived conversations can still be appended to here. Whether that is allowed
// is a use-case decision, not a storage rule.
export interface MessageRepository {
  /**
   * Assigns the next `sequence`. Throws, in this order, `invalid_status`,
   * `conversation_not_found`, then `invalid_message` or `message_too_large`
   * (message and metadata).
   */
  append(input: NewMessage): StoredMessage;
  /**
   * One message of that conversation, or null. A message of another conversation and an unknown
   * id are both null, so an id reveals nothing about other conversations.
   */
  get(conversationId: string, messageId: string): StoredMessage | null;
  /** `sequence` ASC. Throws `conversation_not_found`. */
  list(conversationId: string, request: PageRequest): Page<StoredMessage>;
  /** The last `limit` messages, ascending. `limit` follows `resolvePageLimit` (1..MAX). */
  listRecent(conversationId: string, limit: number): readonly StoredMessage[];
  /**
   * Throws, in this order, `invalid_status`, `message_not_found`,
   * `invalid_status_transition`, (`stale` is returned here, not thrown),
   * `role_changed`, then `invalid_message` or `message_too_large`.
   * The message must belong to `conversationId`: another conversation's message
   * and an unknown id are both `message_not_found`, so ids reveal nothing.
   */
  transitionStatus(
    conversationId: string,
    messageId: string,
    change: StatusChange,
  ): StatusTransitionResult;
  /**
   * Startup recovery: a message still `streaming` belongs to a run that died with
   * the previous process, so it becomes `failed`. Returns the number of messages
   * changed. Content, sequence and `updatedAt` stay as they were.
   * Call it only at startup, before any run exists: with live runs it would fail them.
   * Startup reconciliation runs it right after `RunRepository.interruptUnfinished`, as the
   * sweep for placeholders that no run row covers (ADR-0020).
   */
  failInterruptedStreaming(): number;
}

export interface ChatRepositories {
  readonly conversations: ConversationRepository;
  readonly messages: MessageRepository;
  readonly runs: RunRepository;
  readonly toolExecutions: ToolExecutionRepository;
  readonly approvals: ApprovalRepository;
}

export interface ChatRepositoryDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /**
   * The audit trail (P5-05, ADR-0041). The SQLite repositories write their facts through it in
   * the same transaction as the state change. Absent: nothing is audited (unit tests).
   */
  readonly audit?: AuditSink;
}
