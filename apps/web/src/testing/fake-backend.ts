import { ApiError, type ApiClient } from "@anton/api-client";
import {
  isTerminalEvent,
  MAX_REQUEST_TITLE_LENGTH,
  type AntonEvent,
  type ConversationDto,
  type MessageDto,
} from "@anton/shared";
import { vi } from "vitest";
import { conversationDto, messageDto } from "./chat-fixtures.js";
import { TEST_RUN_ID } from "./events.js";
import { createFakeApiClient } from "./fake-api-client.js";
import { createScriptedRun, type ScriptedRun } from "./scripted-run.js";

const FIRST_TIMESTAMP_MS = Date.parse("2026-03-01T00:00:00.000Z");

// The server's rules, restated here because the web app cannot import the domain or the server:
// the default title, the page size and ordering (ADR-0016) and the first-message title
// (derive-conversation-title.ts).
const DEFAULT_CONVERSATION_TITLE = "New conversation";
const DEFAULT_PAGE_LIMIT = 50;
const MAX_DERIVED_TITLE_CODE_POINTS = 60;
const ELLIPSIS = "…";
const CURSOR_SEPARATOR = "|";
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const SPACE_LIKE_RUN = /[\s\u0000-\u001F\u007F]+/g;
const INVISIBLE_CHARACTERS = /[\p{Default_Ignorable_Code_Point}\u2800]/gu;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// What the domain rejects in a title.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const FORBIDDEN_TITLE_CHARACTERS = /[\u0000-\u001F\u007F\u2028\u2029]|[\uD800-\uDFFF]/;

/** Same semantics as the server: one line, no invisible characters, 60 code points, null if empty. */
function deriveTitle(text: string): string | null {
  const singleLine = text
    .replace(LONE_SURROGATE, "")
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(SPACE_LIKE_RUN, " ")
    .trim();
  if (singleLine === "") return null;
  const codePoints = Array.from(singleLine);
  if (codePoints.length <= MAX_DERIVED_TITLE_CODE_POINTS) return singleLine;
  return `${codePoints.slice(0, MAX_DERIVED_TITLE_CODE_POINTS).join("").trimEnd()}${ELLIPSIS}`;
}

/** Updated-at descending, then id descending: the server's list order. */
function compareListOrder(
  a: Pick<ConversationDto, "updatedAt" | "id">,
  b: Pick<ConversationDto, "updatedAt" | "id">,
): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

const apiError = (code: ApiError["code"], status: number): ApiError =>
  new ApiError({ code, status, requestId: "req_fake" });

interface StoredConversation {
  dto: ConversationDto;
  messages: MessageDto[];
}

export interface SeedConversation {
  readonly id: string;
  readonly title: string;
  readonly activeRunId?: string;
  readonly messages?: readonly string[];
}

type FailableMethod = "listConversations" | "updateConversation" | "createConversation";

/**
 * A small in-memory server behind the ApiClient interface, close to the real one: the list is
 * newest-first with keyset paging, a new conversation is titled "New conversation" and takes a
 * title from its first message, a send to an archived or busy conversation is a 409, a title is
 * validated, and a terminal event on `run` ends the run. Each write advances a fake clock, so
 * the order is deterministic. The run stream is hand-driven through `run`.
 */
export function createFakeBackend(seed: readonly SeedConversation[] = []) {
  let tick = 0;
  let createdCount = 0;
  const nextTimestamp = (): string => new Date(FIRST_TIMESTAMP_MS + 1000 * ++tick).toISOString();
  const store = new Map<string, StoredConversation>();
  const failures = new Map<FailableMethod, Error[]>();
  const scriptedRun = createScriptedRun();
  // A terminal event ends the run on the server: the conversation is no longer busy.
  const run: ScriptedRun = {
    stream: (runId, options) => scriptedRun.stream(runId, options),
    push: (event: AntonEvent) => {
      if (isTerminalEvent(event)) {
        for (const stored of store.values()) {
          if (stored.dto.activeRunId === event.runId) {
            stored.dto = { ...stored.dto, activeRunId: null };
          }
        }
      }
      scriptedRun.push(event);
    },
    fail: (error) => {
      scriptedRun.fail(error);
    },
    end: () => {
      scriptedRun.end();
    },
    calls: scriptedRun.calls,
    get isAborted() {
      return scriptedRun.isAborted;
    },
  };

  const add = (item: SeedConversation): StoredConversation => {
    const timestamp = nextTimestamp();
    const stored: StoredConversation = {
      dto: conversationDto({
        id: item.id,
        title: item.title,
        createdAt: timestamp,
        updatedAt: timestamp,
        activeRunId: item.activeRunId ?? null,
      }),
      messages: (item.messages ?? []).map((text, index) =>
        messageDto({
          id: `msg_${item.id.slice(5)}x${String(index)}`,
          conversationId: item.id,
          sequence: index + 1,
          role: index % 2 === 0 ? "user" : "assistant",
          text,
        }),
      ),
    };
    store.set(item.id, stored);
    return stored;
  };
  // Seeded in order, so the last one is the newest.
  seed.forEach(add);

  const find = (id: string): StoredConversation => {
    const found = store.get(id);
    if (found === undefined) throw apiError("conversation_not_found", 404);
    return found;
  };

  // The server's title rules: oversize is validation_failed, blank or control characters are
  // invalid_title. Returns the trimmed title.
  const validatedTitle = (raw: string): string => {
    const title = raw.trim();
    if (title.length > MAX_REQUEST_TITLE_LENGTH) throw apiError("validation_failed", 400);
    if (title === "" || FORBIDDEN_TITLE_CHARACTERS.test(title)) {
      throw apiError("invalid_title", 400);
    }
    return title;
  };

  const keyOf = (dto: ConversationDto): string => `${dto.updatedAt}${CURSOR_SEPARATOR}${dto.id}`;
  const parseCursor = (cursor: string): Pick<ConversationDto, "updatedAt" | "id"> => {
    const [updatedAt, id, ...extra] = cursor.split(CURSOR_SEPARATOR);
    if (updatedAt === undefined || id === undefined || extra.length > 0) {
      throw apiError("invalid_cursor", 400);
    }
    return { updatedAt, id };
  };

  // A failed request is a rejected promise: a synchronous throw would skip the caller's catch.
  const settle = <T>(compute: () => T): Promise<T> => {
    try {
      return Promise.resolve(compute());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("unexpected"));
    }
  };

  const scheduledFailure = (method: FailableMethod): Promise<never> | null => {
    const error = failures.get(method)?.shift();
    return error === undefined ? null : Promise.reject(error);
  };

  const spies = {
    listConversations: vi.fn<ApiClient["listConversations"]>(
      (options) =>
        scheduledFailure("listConversations") ??
        settle(() => {
          const limit = options?.limit ?? DEFAULT_PAGE_LIMIT;
          const after = options?.cursor === undefined ? null : parseCursor(options.cursor);
          const ordered = [...store.values()]
            .map((stored) => stored.dto)
            .filter((dto) => dto.archivedAt === null)
            .sort(compareListOrder)
            .filter((dto) => after === null || compareListOrder(after, dto) < 0);
          const items = ordered.slice(0, limit);
          const last = items.at(-1);
          const hasMore = ordered.length > limit && last !== undefined;
          return { items, nextCursor: hasMore ? keyOf(last) : null };
        }),
    ),
    createConversation: vi.fn<ApiClient["createConversation"]>(
      (input) =>
        scheduledFailure("createConversation") ??
        settle(() => {
          createdCount += 1;
          const title =
            input?.title === undefined ? DEFAULT_CONVERSATION_TITLE : validatedTitle(input.title);
          return add({ id: `conv_NEW${String(createdCount)}`, title }).dto;
        }),
    ),
    getConversation: vi.fn<ApiClient["getConversation"]>((id) => settle(() => find(id).dto)),
    listMessages: vi.fn<ApiClient["listMessages"]>((id) =>
      settle(() => ({ items: find(id).messages, nextCursor: null })),
    ),
    sendMessage: vi.fn<ApiClient["sendMessage"]>((id, text) =>
      settle(() => {
        const stored = find(id);
        if (stored.dto.archivedAt !== null) throw apiError("conversation_archived", 409);
        if (stored.dto.activeRunId !== null) throw apiError("conversation_busy", 409);
        const isFirstMessage = stored.messages.length === 0;
        stored.messages.push(
          messageDto({
            id: `msg_${id.slice(5)}x${String(stored.messages.length)}`,
            conversationId: id,
            sequence: stored.messages.length + 1,
            text,
          }),
        );
        const derived =
          isFirstMessage && stored.dto.title === DEFAULT_CONVERSATION_TITLE
            ? deriveTitle(text)
            : null;
        const title = derived ?? stored.dto.title;
        stored.dto = { ...stored.dto, title, updatedAt: nextTimestamp(), activeRunId: TEST_RUN_ID };
        return { runId: TEST_RUN_ID };
      }),
    ),
    updateConversation: vi.fn<ApiClient["updateConversation"]>(
      (id, patch) =>
        scheduledFailure("updateConversation") ??
        settle(() => {
          const stored = find(id);
          const title = patch.title === undefined ? undefined : validatedTitle(patch.title);
          // A rename keeps `updatedAt`: it means message activity.
          stored.dto = {
            ...stored.dto,
            ...(title === undefined ? {} : { title }),
            ...(patch.archived === undefined
              ? {}
              : { archivedAt: patch.archived ? nextTimestamp() : null }),
          };
          return stored.dto;
        }),
    ),
    streamRunEvents: vi.fn<ApiClient["streamRunEvents"]>((runId, options) =>
      scriptedRun.stream(runId, options),
    ),
  };

  // The shape of the server's own failure, so a test does not rebuild an ApiError each time.
  const serverError = (): ApiError =>
    new ApiError({ code: "internal_error", status: 500, requestId: "req_fake" });

  return {
    client: createFakeApiClient(undefined, spies),
    run,
    spies,
    /** The next call to `method` rejects with `error` (an internal server error by default). */
    failNext: (method: FailableMethod, error: Error = serverError()): void => {
      failures.set(method, [...(failures.get(method) ?? []), error]);
    },
    /** What the server holds for `id`. */
    serverTitle: (id: string): string => find(id).dto.title,
  };
}

export type FakeBackend = ReturnType<typeof createFakeBackend>;
