import { ApiError } from "@anton/api-client";
import type { MemoryReindexResponse, MemoryStatusResponse } from "@anton/shared";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { describeMemoryError } from "./memory-errors.js";

/** Status is refreshed this often while a reindex of another client may be running. */
export const STATUS_POLL_MS = 3000;
/** A bounded number of polls after a reindex that answered `already_running`. */
export const MAX_POLLS = 20;

export type ReindexNotice =
  | { readonly kind: "none" }
  | {
      readonly kind: "completed";
      readonly result: Extract<MemoryReindexResponse, { outcome: "completed" }>;
    }
  | { readonly kind: "already_running" }
  /** Polling gave up while another reindex may still be running. */
  | { readonly kind: "still_running" }
  | { readonly kind: "error"; readonly message: string };

interface State {
  readonly load: "loading" | "ready" | "error" | "disabled";
  readonly status: MemoryStatusResponse | null;
  readonly message: string | null;
  readonly reindexing: boolean;
  readonly notice: ReindexNotice;
  readonly polling: boolean;
}

type Action =
  | { readonly type: "loaded"; readonly status: MemoryStatusResponse }
  | { readonly type: "failed"; readonly message: string; readonly disabled: boolean }
  | { readonly type: "reindexStarted" }
  | { readonly type: "reindexFinished"; readonly notice: ReindexNotice; readonly polling: boolean }
  | { readonly type: "pollingStopped" }
  | { readonly type: "pollingGaveUp" };

const INITIAL: State = {
  load: "loading",
  status: null,
  message: null,
  reindexing: false,
  notice: { kind: "none" },
  polling: false,
};

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "loaded":
      return { ...state, load: "ready", status: action.status, message: null };
    case "failed":
      return {
        ...state,
        // Keep a status that was already shown: a failed refresh must not blank the panel.
        load:
          state.status !== null && !action.disabled
            ? "ready"
            : action.disabled
              ? "disabled"
              : "error",
        message: action.message,
      };
    case "reindexStarted":
      return { ...state, reindexing: true, notice: { kind: "none" } };
    case "reindexFinished":
      return { ...state, reindexing: false, notice: action.notice, polling: action.polling };
    case "pollingStopped":
      return { ...state, polling: false };
    case "pollingGaveUp":
      return { ...state, polling: false, notice: { kind: "still_running" } };
  }
}

export interface IndexStatus {
  readonly state: State;
  readonly refresh: () => void;
  readonly reindex: (force: boolean) => void;
}

/**
 * Loads the index status and runs a reindex. Single-flight twice over: a synchronous ref stops a
 * double click, and the server answers `already_running` for a run from elsewhere, which is shown
 * as information while the status is refreshed on a bounded interval. Timers and requests end
 * with the component.
 */
export function useIndexStatus(): IndexStatus {
  const api = useApiClient();
  const [state, dispatch] = useReducer(reducer, INITIAL);
  const scopeRef = useRef(new AbortController());
  const reindexingRef = useRef(false);
  const pollsRef = useRef(0);
  const requestCountRef = useRef(0);
  const appliedRef = useRef(0);
  const statusInFlightRef = useRef(false);

  const fetchStatus = useCallback(async (): Promise<void> => {
    const { signal } = scopeRef.current;
    requestCountRef.current += 1;
    const sequence = requestCountRef.current;
    statusInFlightRef.current = true;
    try {
      const status = await api.getMemoryStatus({ signal });
      // A response older than one already shown is dropped.
      if (!signal.aborted && sequence > appliedRef.current) {
        appliedRef.current = sequence;
        dispatch({ type: "loaded", status });
      }
    } catch (error) {
      if (signal.aborted || sequence < appliedRef.current) return;
      const info = describeMemoryError(error);
      appliedRef.current = sequence;
      dispatch({ type: "failed", message: info.message, disabled: info.disabled });
    } finally {
      statusInFlightRef.current = false;
    }
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    scopeRef.current = controller;
    void fetchStatus();
    return () => {
      controller.abort();
    };
  }, [fetchStatus]);

  const { polling } = state;
  useEffect(() => {
    if (!polling) return;
    pollsRef.current = 0;
    const timer = setInterval(() => {
      pollsRef.current += 1;
      // A slow answer must not pile up requests: skip the tick while one is still out.
      if (!statusInFlightRef.current) void fetchStatus();
      if (pollsRef.current >= MAX_POLLS) dispatch({ type: "pollingGaveUp" });
    }, STATUS_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [polling, fetchStatus]);

  const reindex = useCallback(
    (force: boolean): void => {
      if (reindexingRef.current) return;
      reindexingRef.current = true;
      dispatch({ type: "reindexStarted" });
      const { signal } = scopeRef.current;
      api.reindexMemory({ signal, force }).then(
        (result) => {
          reindexingRef.current = false;
          if (signal.aborted) return;
          if (result.outcome === "already_running") {
            dispatch({
              type: "reindexFinished",
              notice: { kind: "already_running" },
              polling: true,
            });
          } else {
            dispatch({
              type: "reindexFinished",
              notice: { kind: "completed", result },
              polling: false,
            });
          }
          void fetchStatus();
        },
        (error: unknown) => {
          reindexingRef.current = false;
          if (signal.aborted) return;
          const message =
            error instanceof ApiError && error.code === "memory_unavailable"
              ? "The vault could not be listed, or it looked empty. Nothing was changed."
              : describeMemoryError(error).message;
          dispatch({ type: "reindexFinished", notice: { kind: "error", message }, polling: false });
        },
      );
    },
    [api, fetchStatus],
  );

  const refresh = useCallback((): void => {
    void fetchStatus();
  }, [fetchStatus]);

  return { state, refresh, reindex };
}
