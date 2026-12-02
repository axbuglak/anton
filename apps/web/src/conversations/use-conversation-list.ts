import { ApiError } from "@anton/api-client";
import {
  MAX_REQUEST_TITLE_LENGTH,
  updateConversationRequestSchema,
  type ConversationDto,
  type UpdateConversationRequest,
} from "@anton/shared";
import { useCallback, useEffect, useMemo, useReducer, useRef, type RefObject } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { describeError } from "../chat/error-messages.js";
import { useLatestRef } from "../chat/use-latest-ref.js";
import { applyOverrides, initialListState, listReducer } from "./list-state.js";
import { LIST_PAGE_SIZE, type ActionResult, type UseConversationListResult } from "./list-types.js";

const OK: ActionResult = { ok: true };
const NOT_FOUND_STATUS = 404;

/** Fixed texts, like the chat errors: server text never reaches the page. */
export const LIST_ACTION_MESSAGES = {
  busy: "Another change to this conversation is still in progress.",
  emptyTitle: "A title cannot be empty.",
  titleTooLong: `Use at most ${String(MAX_REQUEST_TITLE_LENGTH)} characters.`,
  invalidRequest: "That title is not valid.",
} as const;

// Reads through a function so the compiler does not narrow a flag that another call may flip.
function isSet(flag: RefObject<boolean>): boolean {
  return flag.current;
}

function failure(message: string): ActionResult {
  return { ok: false, message };
}

// The page was left while the request ran: nobody sees this result, it only has to be total.
const ABANDONED = failure("The change was interrupted.");

function isNotFound(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === NOT_FOUND_STATUS &&
    error.code === "conversation_not_found"
  );
}

// The title is validated before the request, so `validation_failed` is a rare mismatch: the chat
// text for it talks about messages and would confuse here.
function describeActionError(error: unknown): ActionResult {
  if (error instanceof ApiError && error.code === "validation_failed") {
    return failure(LIST_ACTION_MESSAGES.invalidRequest);
  }
  return failure(describeError(error).message);
}

function validateTitle(rawTitle: string): { readonly title: string } | ActionResult {
  const title = rawTitle.trim();
  if (title === "") return failure(LIST_ACTION_MESSAGES.emptyTitle);
  if (!updateConversationRequestSchema.safeParse({ title }).success) {
    return failure(LIST_ACTION_MESSAGES.titleTooLong);
  }
  return { title };
}

/**
 * The first page of conversations plus keyset paging, background refresh and the rename, archive
 * and restore actions. Everything aborts on unmount.
 *
 * Refreshes never overlap: one in flight, at most one queued behind it. A mutation that settles
 * while a refresh is in flight invalidates that refresh (its page may predate the change) and
 * queues a new one.
 */
export function useConversationList(
  options: { readonly pageSize?: number } = {},
): UseConversationListResult {
  const pageSize = options.pageSize ?? LIST_PAGE_SIZE;
  const api = useApiClient();
  const [state, dispatch] = useReducer(listReducer, initialListState);
  const latestState = useLatestRef(state);

  // Aborted on unmount. Replaced when effects run again (StrictMode, <Activity>).
  const scopeRef = useRef(new AbortController());
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  // Bumped when a mutation settles: a refresh that started before it is stale.
  const generationRef = useRef(0);
  const isLoadingMoreRef = useRef(false);
  // Synchronous, so two quick clicks cannot both reach the server before React re-renders.
  const pendingIdsRef = useRef(new Set<string>());

  const runRefresh = useCallback(async (): Promise<void> => {
    const { signal } = scopeRef.current;
    const generation = generationRef.current;
    refreshInFlightRef.current = true;
    refreshQueuedRef.current = false;
    try {
      const page = await api.listConversations({ limit: pageSize, signal });
      if (signal.aborted) return;
      if (generation === generationRef.current) dispatch({ type: "firstPageLoaded", page });
    } catch {
      if (signal.aborted) return;
      // A queued refresh is about to run and will report its own outcome.
      if (!isSet(refreshQueuedRef)) dispatch({ type: "firstLoadFailed" });
    }
    refreshInFlightRef.current = false;
    if (isSet(refreshQueuedRef)) await runRefresh();
  }, [api, pageSize]);

  const requestRefresh = useCallback((): void => {
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    void runRefresh();
  }, [runRefresh]);

  const invalidateInFlightRefresh = useCallback((): void => {
    generationRef.current += 1;
    if (refreshInFlightRef.current) refreshQueuedRef.current = true;
  }, []);

  useEffect(() => {
    const scope = new AbortController();
    scopeRef.current = scope;
    requestRefresh();
    return () => {
      scope.abort();
      refreshInFlightRef.current = false;
      refreshQueuedRef.current = false;
      isLoadingMoreRef.current = false;
    };
  }, [requestRefresh]);

  const reload = useCallback((): void => {
    dispatch({ type: "loadStarted" });
    requestRefresh();
  }, [requestRefresh]);

  const loadMore = useCallback((): void => {
    const { cursor, status } = latestState.current;
    if (cursor === null || status !== "ready" || isLoadingMoreRef.current) return;
    const { signal } = scopeRef.current;
    isLoadingMoreRef.current = true;
    dispatch({ type: "loadMoreStarted" });
    api
      .listConversations({ limit: pageSize, cursor, signal })
      .then((page) => {
        if (signal.aborted) return;
        isLoadingMoreRef.current = false;
        dispatch({ type: "loadMoreSucceeded", requestedCursor: cursor, page });
      })
      .catch(() => {
        if (signal.aborted) return;
        isLoadingMoreRef.current = false;
        dispatch({ type: "loadMoreFailed" });
      });
  }, [api, latestState, pageSize]);

  /**
   * Runs one change to a conversation. A second change to the same id while one is pending is
   * refused. `null` means the scope was aborted: the page is gone, so nothing is applied.
   */
  const patch = useCallback(
    async (
      id: string,
      body: UpdateConversationRequest,
    ): Promise<{ readonly conversation: ConversationDto } | { readonly error: unknown } | null> => {
      const { signal } = scopeRef.current;
      try {
        const conversation = await api.updateConversation(id, body, { signal });
        return signal.aborted ? null : { conversation };
      } catch (error) {
        return signal.aborted ? null : { error };
      }
    },
    [api],
  );

  const runExclusive = useCallback(
    async (id: string, action: () => Promise<ActionResult>): Promise<ActionResult> => {
      if (pendingIdsRef.current.has(id)) return failure(LIST_ACTION_MESSAGES.busy);
      pendingIdsRef.current.add(id);
      try {
        return await action();
      } finally {
        pendingIdsRef.current.delete(id);
      }
    },
    [],
  );

  const dropMissing = useCallback(
    (id: string): void => {
      dispatch({ type: "removed", id });
      invalidateInFlightRefresh();
      requestRefresh();
    },
    [invalidateInFlightRefresh, requestRefresh],
  );

  const rename = useCallback(
    (id: string, rawTitle: string): Promise<ActionResult> => {
      const validated = validateTitle(rawTitle);
      if (!("title" in validated)) return Promise.resolve(validated);
      const { title } = validated;
      const current = latestState.current.items.find((item) => item.id === id);
      if (current?.title === title) return Promise.resolve(OK);

      return runExclusive(id, async () => {
        dispatch({ type: "titleOverridden", id, title });
        const outcome = await patch(id, { title });
        if (outcome === null) return ABANDONED;
        if ("error" in outcome) {
          dispatch({ type: "overrideCleared", id });
          if (isNotFound(outcome.error)) dropMissing(id);
          return describeActionError(outcome.error);
        }
        dispatch({ type: "renamed", conversation: outcome.conversation });
        invalidateInFlightRefresh();
        return OK;
      });
    },
    [dropMissing, invalidateInFlightRefresh, latestState, patch, runExclusive],
  );

  const archive = useCallback(
    (id: string): Promise<ActionResult> =>
      runExclusive(id, async () => {
        const outcome = await patch(id, { archived: true });
        if (outcome === null) return ABANDONED;
        if ("error" in outcome) {
          // Already gone elsewhere: the person's goal (it is not in the list) holds.
          if (!isNotFound(outcome.error)) return describeActionError(outcome.error);
          dropMissing(id);
          return OK;
        }
        dispatch({ type: "removed", id });
        invalidateInFlightRefresh();
        return OK;
      }),
    [dropMissing, invalidateInFlightRefresh, patch, runExclusive],
  );

  const restore = useCallback(
    (id: string): Promise<ActionResult> =>
      runExclusive(id, async () => {
        const outcome = await patch(id, { archived: false });
        if (outcome === null) return ABANDONED;
        if ("error" in outcome) {
          if (isNotFound(outcome.error)) dropMissing(id);
          return describeActionError(outcome.error);
        }
        dispatch({ type: "restored", conversation: outcome.conversation });
        invalidateInFlightRefresh();
        requestRefresh();
        return OK;
      }),
    [dropMissing, invalidateInFlightRefresh, patch, requestRefresh, runExclusive],
  );

  const items = useMemo(
    () => applyOverrides(state.items, state.overrides),
    [state.items, state.overrides],
  );

  return {
    status: state.status,
    items,
    hasMore: state.cursor !== null,
    isLoadingMore: state.isLoadingMore,
    loadMoreFailed: state.loadMoreFailed,
    refresh: reload,
    retry: reload,
    loadMore,
    rename,
    archive,
    restore,
  };
}
