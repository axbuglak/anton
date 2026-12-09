import type { MemoryRecordDto, MemoryRecordEditRequest } from "@anton/shared";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { describeMemoryError, isRecordGone } from "./memory-errors.js";
import {
  initialReviewState,
  matchesFilter,
  reviewReducer,
  type ReviewFilter,
  type ReviewState,
} from "./review-state.js";

const PAGE_LIMIT = 50;
export const GONE_NOTE = "That memory no longer exists. It was removed from the list.";
export const RELOADED_NOTE = "That memory had changed. It was reloaded: check it and try again.";

// Read through a function: the compiler would narrow `signal.aborted` after an earlier check,
// although the signal can abort while a request is awaited.
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export type ItemResult =
  | { readonly ok: true; readonly movedTo?: MemoryRecordDto["reviewStatus"] }
  | { readonly ok: false };

export interface ReviewQueue {
  readonly state: ReviewState;
  readonly setFilter: (filter: ReviewFilter) => void;
  readonly retry: () => void;
  readonly loadMore: () => void;
  readonly confirm: (id: string) => Promise<ItemResult>;
  readonly reject: (id: string) => Promise<ItemResult>;
  readonly edit: (id: string, patch: MemoryRecordEditRequest) => Promise<ItemResult>;
  readonly remove: (id: string) => Promise<ItemResult>;
}

/**
 * No optimistic updates: the list changes only from a server response. An item has at most one
 * request in flight (a synchronous guard, so two quick clicks cannot both go out), a 404 removes
 * the item and a 409 reloads it.
 */
export function useReviewQueue(): ReviewQueue {
  const api = useApiClient();
  const [state, dispatch] = useReducer(reviewReducer, initialReviewState);
  const { filter } = state;
  const inFlightRef = useRef(new Set<string>());
  const scopeRef = useRef(new AbortController());
  const cursorRef = useRef<string | null>(null);
  const [reloadToken, bump] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    const controller = new AbortController();
    scopeRef.current = controller;
    inFlightRef.current = new Set();
    dispatch({ type: "loadStarted" });
    api
      .listMemoryRecords({
        ...(filter === "all" ? {} : { status: filter }),
        limit: PAGE_LIMIT,
        signal: controller.signal,
      })
      .then(
        (page) => {
          if (controller.signal.aborted) return;
          cursorRef.current = page.nextCursor;
          dispatch({ type: "loaded", items: page.items, nextCursor: page.nextCursor });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          dispatch({ type: "loadFailed", message: describeMemoryError(error).message });
        },
      );
    return () => {
      controller.abort();
    };
  }, [api, filter, reloadToken]);

  const setFilter = useCallback((next: ReviewFilter): void => {
    dispatch({ type: "filterChanged", filter: next });
  }, []);

  const retry = useCallback((): void => {
    bump();
  }, []);

  const loadMore = useCallback((): void => {
    const cursor = cursorRef.current;
    const { signal } = scopeRef.current;
    // Captured now: a filter change swaps the Set, and a late finish must not touch the new one.
    const inFlight = inFlightRef.current;
    if (cursor === null || inFlight.has("more")) return;
    inFlight.add("more");
    dispatch({ type: "moreStarted" });
    api
      .listMemoryRecords({
        ...(filter === "all" ? {} : { status: filter }),
        limit: PAGE_LIMIT,
        cursor,
        signal,
      })
      .then(
        (page) => {
          if (signal.aborted) return;
          cursorRef.current = page.nextCursor;
          dispatch({ type: "moreLoaded", items: page.items, nextCursor: page.nextCursor });
        },
        (error: unknown) => {
          if (signal.aborted) return;
          dispatch({ type: "moreFailed", message: describeMemoryError(error).message });
        },
      )
      .finally(() => {
        inFlight.delete("more");
      });
  }, [api, filter]);

  const runItemAction = useCallback(
    async (
      id: string,
      call: (signal: AbortSignal) => Promise<MemoryRecordDto | "deleted">,
    ): Promise<ItemResult> => {
      const inFlight = inFlightRef.current;
      if (inFlight.has(id)) return { ok: false };
      inFlight.add(id);
      const { signal } = scopeRef.current;
      dispatch({ type: "itemStarted", id });
      try {
        const result = await call(signal);
        if (signal.aborted) return { ok: false };
        if (result === "deleted") dispatch({ type: "itemRemoved", id });
        else dispatch({ type: "itemReplaced", item: result });
        if (result !== "deleted" && !matchesFilter(filter, result)) {
          return { ok: true, movedTo: result.reviewStatus };
        }
        return { ok: true };
      } catch (error) {
        if (signal.aborted) return { ok: false };
        if (isRecordGone(error)) {
          dispatch({ type: "itemRemoved", id, note: GONE_NOTE });
          return { ok: false };
        }
        const info = describeMemoryError(error);
        if (info.staleItem) {
          // 409: the stored state differs from what is shown. Show the server's version.
          try {
            const fresh = await api.getMemoryRecord(id, { signal });
            if (!isAborted(signal)) {
              dispatch({
                type: "itemReplaced",
                item: fresh,
                note: `${info.message} ${RELOADED_NOTE}`,
              });
            }
          } catch (reloadError) {
            if (!isAborted(signal)) {
              if (isRecordGone(reloadError)) dispatch({ type: "itemRemoved", id, note: GONE_NOTE });
              else dispatch({ type: "itemFailed", id, message: info.message });
            }
          }
          return { ok: false };
        }
        dispatch({ type: "itemFailed", id, message: info.message });
        return { ok: false };
      } finally {
        inFlight.delete(id);
      }
    },
    [api, filter],
  );

  const confirm = useCallback(
    (id: string) => runItemAction(id, (signal) => api.confirmMemoryRecord(id, { signal })),
    [api, runItemAction],
  );
  const reject = useCallback(
    (id: string) => runItemAction(id, (signal) => api.rejectMemoryRecord(id, { signal })),
    [api, runItemAction],
  );
  const edit = useCallback(
    (id: string, patch: MemoryRecordEditRequest) =>
      runItemAction(id, (signal) => api.editMemoryRecord(id, patch, { signal })),
    [api, runItemAction],
  );
  const remove = useCallback(
    (id: string) =>
      runItemAction(id, async (signal) => {
        await api.deleteMemoryRecord(id, { signal });
        return "deleted" as const;
      }),
    [api, runItemAction],
  );

  return { state, setFilter, retry, loadMore, confirm, reject, edit, remove };
}
