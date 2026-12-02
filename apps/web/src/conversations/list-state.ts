import type { ConversationDto, Page } from "@anton/shared";

type ListKey = Pick<ConversationDto, "id" | "updatedAt">;

export type ListStatus = "loading" | "ready" | "error";

/** Loaded items plus the cursor after the last one. `cursor === null` means the list is complete. */
export interface LoadedRange {
  readonly items: readonly ConversationDto[];
  readonly cursor: string | null;
}

export interface ListState extends LoadedRange {
  readonly status: ListStatus;
  readonly isLoadingMore: boolean;
  readonly loadMoreFailed: boolean;
  /** Optimistic titles by conversation id, shown over the items until the rename settles. */
  readonly overrides: ReadonlyMap<string, string>;
  /**
   * Sort keys of rows removed locally (archived or gone), by id. A row that was loaded when it
   * left lies inside the loaded range, so an Undo may put it back even though more pages exist:
   * the cursor still points past its place. Cleared when a refresh replaces the cursor.
   */
  readonly removedKeys: ReadonlyMap<string, ListKey>;
}

/** Tombstones kept at most: a long session of archiving cannot grow the state without bound. */
export const MAX_REMOVED_KEYS = 100;

export const initialListState: ListState = {
  status: "loading",
  items: [],
  cursor: null,
  isLoadingMore: false,
  loadMoreFailed: false,
  overrides: new Map(),
  removedKeys: new Map(),
};

/**
 * The server's order: `updatedAt` descending, then `id` descending (ADR-0016). Timestamps are
 * UTC ISO strings of one format, so a plain string comparison orders them.
 */
export function compareListOrder(a: ListKey, b: ListKey): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

/**
 * Folds a freshly fetched first page into what is already loaded. The page is authoritative for
 * its own range, so an item that moved up or was archived elsewhere is taken from it. Older
 * pages the person already scrolled to stay: the old items that sort after the page's last item
 * are kept, with the old cursor (null when everything was loaded already). A page that ends the
 * list (no `nextCursor`) drops them, because the server says nothing follows.
 */
export function mergeFirstPage(prev: LoadedRange, page: Page<ConversationDto>): LoadedRange {
  const last = page.items.at(-1);
  const canKeepTail = last !== undefined && page.nextCursor !== null;
  if (!canKeepTail) return { items: page.items, cursor: page.nextCursor };

  const pageIds = new Set(page.items.map((item) => item.id));
  const tail = prev.items.filter(
    (item) => !pageIds.has(item.id) && compareListOrder(item, last) > 0,
  );
  if (tail.length === 0) return { items: page.items, cursor: page.nextCursor };
  return { items: [...page.items, ...tail], cursor: prev.cursor };
}

/** Appends the page after the loaded items. An id that is already loaded keeps its place. */
export function appendPage(items: readonly ConversationDto[], page: Page<ConversationDto>) {
  const loadedIds = new Set(items.map((item) => item.id));
  return [...items, ...page.items.filter((item) => !loadedIds.has(item.id))];
}

/**
 * Puts `item` at its sorted place, replacing an item with the same id. With more pages still
 * to load, an item that sorts after the last loaded one is not inserted: it belongs to a page
 * the person has not reached, and the next refresh or load-more brings it.
 */
export function insertSorted(
  items: readonly ConversationDto[],
  item: ConversationDto,
  hasMore: boolean,
): readonly ConversationDto[] {
  const others = items.filter((existing) => existing.id !== item.id);
  const last = others.at(-1);
  if (hasMore && last !== undefined && compareListOrder(item, last) > 0) return others;

  const position = others.findIndex((existing) => compareListOrder(existing, item) > 0);
  if (position === -1) return [...others, item];
  return [...others.slice(0, position), item, ...others.slice(position)];
}

/** Shows optimistic titles over the items. Returns `items` itself when there is nothing to show. */
export function applyOverrides(
  items: readonly ConversationDto[],
  overrides: ReadonlyMap<string, string>,
): readonly ConversationDto[] {
  if (overrides.size === 0) return items;
  return items.map((item) => {
    const title = overrides.get(item.id);
    return title === undefined ? item : { ...item, title };
  });
}

export type ListAction =
  /** A retry after a failed first load. */
  | { readonly type: "loadStarted" }
  | { readonly type: "firstPageLoaded"; readonly page: Page<ConversationDto> }
  | { readonly type: "firstLoadFailed" }
  | { readonly type: "loadMoreStarted" }
  | {
      readonly type: "loadMoreSucceeded";
      readonly requestedCursor: string;
      readonly page: Page<ConversationDto>;
    }
  | { readonly type: "loadMoreFailed" }
  | { readonly type: "titleOverridden"; readonly id: string; readonly title: string }
  | { readonly type: "overrideCleared"; readonly id: string }
  | { readonly type: "renamed"; readonly conversation: ConversationDto }
  | { readonly type: "removed"; readonly id: string }
  | { readonly type: "restored"; readonly conversation: ConversationDto };

function withOverride(
  overrides: ReadonlyMap<string, string>,
  id: string,
  title: string | null,
): ReadonlyMap<string, string> {
  const next = new Map(overrides);
  if (title === null) next.delete(id);
  else next.set(id, title);
  return next;
}

function withRemovedKey(
  removedKeys: ReadonlyMap<string, ListKey>,
  removed: ConversationDto | undefined,
): ReadonlyMap<string, ListKey> {
  if (removed === undefined) return removedKeys;
  const next = new Map(removedKeys);
  next.delete(removed.id);
  next.set(removed.id, { id: removed.id, updatedAt: removed.updatedAt });
  if (next.size > MAX_REMOVED_KEYS) {
    const oldest = next.keys().next();
    if (oldest.done !== true) next.delete(oldest.value);
  }
  return next;
}

function withoutRemovedKey(
  removedKeys: ReadonlyMap<string, ListKey>,
  id: string,
): ReadonlyMap<string, ListKey> {
  if (!removedKeys.has(id)) return removedKeys;
  const next = new Map(removedKeys);
  next.delete(id);
  return next;
}

export function listReducer(state: ListState, action: ListAction): ListState {
  switch (action.type) {
    case "loadStarted":
      return state.status === "error" ? { ...state, status: "loading" } : state;
    case "firstPageLoaded": {
      const merged = mergeFirstPage(state, action.page);
      // A new cursor starts after another row: a tombstone no longer says where the row belongs.
      const cursorKept = merged.cursor === state.cursor;
      return {
        ...state,
        ...merged,
        status: "ready",
        removedKeys: cursorKept ? state.removedKeys : new Map(),
      };
    }
    case "firstLoadFailed":
      // A failed background refresh keeps what is shown: only a load that has nothing yet is an error.
      return state.status === "loading" ? { ...state, status: "error" } : state;
    case "loadMoreStarted":
      return { ...state, isLoadingMore: true, loadMoreFailed: false };
    case "loadMoreSucceeded":
      // A refresh that replaced the cursor meanwhile makes this page the wrong continuation.
      if (action.requestedCursor !== state.cursor) return { ...state, isLoadingMore: false };
      return {
        ...state,
        items: appendPage(state.items, action.page),
        cursor: action.page.nextCursor,
        isLoadingMore: false,
      };
    case "loadMoreFailed":
      return { ...state, isLoadingMore: false, loadMoreFailed: true };
    case "titleOverridden":
      return { ...state, overrides: withOverride(state.overrides, action.id, action.title) };
    case "overrideCleared":
      return { ...state, overrides: withOverride(state.overrides, action.id, null) };
    case "renamed":
      // In place: a rename never changes the order (`updatedAt` means message activity).
      return {
        ...state,
        items: state.items.map((item) =>
          item.id === action.conversation.id ? action.conversation : item,
        ),
        overrides: withOverride(state.overrides, action.conversation.id, null),
      };
    case "removed":
      return {
        ...state,
        items: state.items.filter((item) => item.id !== action.id),
        removedKeys: withRemovedKey(
          state.removedKeys,
          state.items.find((item) => item.id === action.id),
        ),
      };
    case "restored": {
      const tombstone = state.removedKeys.get(action.conversation.id);
      const wasInsideLoadedRange =
        tombstone !== undefined && compareListOrder(tombstone, action.conversation) === 0;
      return {
        ...state,
        items: insertSorted(
          state.items,
          action.conversation,
          state.cursor !== null && !wasInsideLoadedRange,
        ),
        removedKeys: withoutRemovedKey(state.removedKeys, action.conversation.id),
      };
    }
  }
}
