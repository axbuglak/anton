import type { MemoryRecordDto } from "@anton/shared";

export const STATUS_LABEL: Record<MemoryRecordDto["reviewStatus"], string> = {
  pending_review: "Pending review",
  confirmed: "Confirmed",
  rejected: "Rejected",
};

export type ReviewFilter = "all" | "pending_review" | "confirmed" | "rejected";

export const REVIEW_FILTERS: readonly { readonly value: ReviewFilter; readonly label: string }[] = [
  { value: "pending_review", label: "Pending review" },
  { value: "confirmed", label: "Confirmed" },
  { value: "rejected", label: "Rejected" },
  // The server hides rejected memories unless they are asked for.
  { value: "all", label: "All (without rejected)" },
];

export interface ReviewState {
  readonly filter: ReviewFilter;
  readonly load: "loading" | "ready" | "error";
  readonly loadError: string | null;
  readonly loadingMore: boolean;
  readonly items: readonly MemoryRecordDto[];
  readonly nextCursor: string | null;
  /** Ids with a request in flight. */
  readonly busy: readonly string[];
  /** A fixed message per item, shown next to it. */
  readonly itemNotes: Readonly<Record<string, string>>;
  /** Polite note about the list itself, such as an item that moved to another status. */
  readonly listNote: string | null;
}

export const initialReviewState: ReviewState = {
  filter: "pending_review",
  load: "loading",
  loadError: null,
  loadingMore: false,
  items: [],
  nextCursor: null,
  busy: [],
  itemNotes: {},
  listNote: null,
};

export type ReviewAction =
  | { readonly type: "filterChanged"; readonly filter: ReviewFilter }
  | { readonly type: "loadStarted" }
  | {
      readonly type: "loaded";
      readonly items: readonly MemoryRecordDto[];
      readonly nextCursor: string | null;
    }
  | { readonly type: "loadFailed"; readonly message: string }
  | { readonly type: "moreStarted" }
  | {
      readonly type: "moreLoaded";
      readonly items: readonly MemoryRecordDto[];
      readonly nextCursor: string | null;
    }
  | { readonly type: "moreFailed"; readonly message: string }
  | { readonly type: "itemStarted"; readonly id: string }
  | { readonly type: "itemReplaced"; readonly item: MemoryRecordDto; readonly note?: string }
  | { readonly type: "itemRemoved"; readonly id: string; readonly note?: string }
  | { readonly type: "itemFailed"; readonly id: string; readonly message: string };

function withoutKey(
  notes: Readonly<Record<string, string>>,
  id: string,
): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(notes).filter(([key]) => key !== id));
}

function finishItem(state: ReviewState, id: string): Pick<ReviewState, "busy"> {
  return { busy: state.busy.filter((busyId) => busyId !== id) };
}

/** Does a memory with this review status belong in the list for `filter`? */
export function matchesFilter(filter: ReviewFilter, item: MemoryRecordDto): boolean {
  if (filter === "all") return item.reviewStatus !== "rejected";
  return item.reviewStatus === filter;
}

function appendUnique(
  existing: readonly MemoryRecordDto[],
  more: readonly MemoryRecordDto[],
): readonly MemoryRecordDto[] {
  const known = new Set(existing.map((item) => item.id));
  return [...existing, ...more.filter((item) => !known.has(item.id))];
}

export function reviewReducer(state: ReviewState, action: ReviewAction): ReviewState {
  switch (action.type) {
    case "filterChanged":
      // The same tab again changes nothing: a reload would never start, and the list would hang.
      if (action.filter === state.filter) return state;
      return { ...initialReviewState, filter: action.filter };
    case "loadStarted":
      return { ...state, load: "loading", loadError: null };
    case "loaded":
      return {
        ...state,
        load: "ready",
        loadError: null,
        loadingMore: false,
        items: action.items,
        nextCursor: action.nextCursor,
        busy: [],
        itemNotes: {},
        listNote: null,
      };
    case "loadFailed":
      return { ...state, load: "error", loadError: action.message };
    case "moreStarted":
      // Keeps an earlier note (an item that no longer exists): loading more does not undo it.
      return { ...state, loadingMore: true };
    case "moreLoaded":
      return {
        ...state,
        loadingMore: false,
        items: appendUnique(state.items, action.items),
        nextCursor: action.nextCursor,
      };
    case "moreFailed":
      return { ...state, loadingMore: false, loadError: action.message };
    case "itemStarted":
      return {
        ...state,
        busy: [...state.busy, action.id],
        itemNotes: withoutKey(state.itemNotes, action.id),
      };
    case "itemReplaced": {
      const base = { ...state, ...finishItem(state, action.item.id) };
      const itemNotes =
        action.note === undefined
          ? withoutKey(state.itemNotes, action.item.id)
          : { ...state.itemNotes, [action.item.id]: action.note };
      // The new status may no longer belong in this list. Its server state is what counts.
      const stays = matchesFilter(state.filter, action.item);
      const items = state.items.flatMap((item) => {
        if (item.id !== action.item.id) return [item];
        return stays ? [action.item] : [];
      });
      const listNote = stays
        ? state.listNote
        : `Moved to ${STATUS_LABEL[action.item.reviewStatus]}.`;
      return { ...base, items, itemNotes, listNote };
    }
    case "itemRemoved":
      return {
        ...state,
        ...finishItem(state, action.id),
        items: state.items.filter((item) => item.id !== action.id),
        itemNotes: withoutKey(state.itemNotes, action.id),
        loadError: action.note ?? state.loadError,
      };
    case "itemFailed":
      return {
        ...state,
        ...finishItem(state, action.id),
        itemNotes: { ...state.itemNotes, [action.id]: action.message },
      };
  }
}
