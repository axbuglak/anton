import { ApiError } from "@anton/api-client";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import { chatReducer, initialChatState } from "./chat-reducer.js";
import type {
  ChatMessage,
  ChatState,
  HistoryState,
  UseRunOptions,
  UseRunResult,
} from "./chat-types.js";
import {
  BUSY_ENDED_ERROR,
  CONNECTION_LOST_ERROR,
  describeError,
  describeReloadableError,
} from "./error-messages.js";
import { createFrameBatcher, defaultFrameScheduler } from "./frame-batcher.js";
import { loadHistory } from "./history-loader.js";
import { followRun } from "./run-stream.js";
import { submitMessage } from "./send-message.js";
import { useLatestRef } from "./use-latest-ref.js";
import { useRunSources } from "./use-run-sources.js";

const SUPERSEDED: ReloadResult = { kind: "superseded" };
const FAILED: ReloadResult = { kind: "failed" };
const NOT_ACCEPTED = { accepted: false } as const;
const ACCEPTED = { accepted: true } as const;

/** What a reload found. `superseded`: a newer reload, a conversation change or an unmount won. */
type ReloadResult =
  | { readonly kind: "attached" | "idle"; readonly messages: readonly ChatMessage[] }
  | { readonly kind: "superseded" | "failed" };

function isConversationNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.code === "conversation_not_found";
}

function lastUserText(messages: readonly ChatMessage[]): string | null {
  return messages.findLast((message) => message.role === "user")?.text ?? null;
}

/**
 * Owns history, the send, the event subscription and cancel for one conversation.
 *
 * Leaving a conversation (switch or unmount) aborts the history load, the send and the stream,
 * but never cancels the server run: it keeps going, and opening the conversation again finds it
 * through `activeRunId` and replays it from the start.
 */
export function useRun(options: UseRunOptions): UseRunResult {
  const api = useApiClient();
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [historyState, setHistoryState] = useState<HistoryState>(
    options.conversationId === null ? "ready" : "loading",
  );
  // Bumped to re-attach to a run whose id did not change (recovery).
  const [attachEpoch, setAttachEpoch] = useState(0);

  const latestState = useLatestRef(state);
  const latestOptions = useLatestRef(options);
  const latestHistoryState = useLatestRef(historyState);
  // Aborted when the conversation changes or the component unmounts.
  const scopeRef = useRef(new AbortController());
  // The id of a conversation this hook created: the navigation to it must not reset the live run.
  const adoptedIdRef = useRef<string | null>(null);
  const recoveryCountRef = useRef(0);
  // True from the start of a recovery until an event arrives again: a second failure in that
  // window is not retried, so a broken connection cannot loop.
  const incidentRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const cancelWhenAcceptedRef = useRef(false);
  // Set synchronously, so two quick clicks cannot both reach the server before React re-renders.
  const stopRequestedRef = useRef(false);
  const localKeyCountRef = useRef(0);

  const currentConversationId = useCallback(
    (): string | null => adoptedIdRef.current ?? latestOptions.current.conversationId,
    [latestOptions],
  );

  const requestCancel = useCallback(
    (targetRunId: string): void => {
      const { signal } = scopeRef.current;
      api.cancelRun(targetRunId, { signal }).catch((error: unknown) => {
        if (signal.aborted) return;
        stopRequestedRef.current = false;
        dispatch({ type: "stopFailed", error: describeError(error) });
      });
    },
    [api],
  );

  const takeCancelRequest = useCallback((): boolean => {
    const wanted = cancelWhenAcceptedRef.current;
    cancelWhenAcceptedRef.current = false;
    return wanted;
  }, []);

  /**
   * Loads what the server saved, then follows the run if one is still active. A Stop clicked
   * while this was pending is passed on to the run found here, and dropped when none is.
   */
  const reloadAndReattach = useCallback(
    async (conversationId: string): Promise<ReloadResult> => {
      const { signal } = scopeRef.current;
      recoveryCountRef.current += 1;
      const attempt = recoveryCountRef.current;
      incidentRef.current = true;
      try {
        // Conversation first: a run that ends between the two reads then shows up as finished
        // history, while the other order could pair a stale "streaming" row with "no active run".
        const { activeRunId } = await api.getConversation(conversationId, { signal });
        const activeRun =
          activeRunId === null ? null : await api.getRun(activeRunId, { signal }).catch(() => null);
        const history = await loadHistory(api, conversationId, signal, {
          pausedRun: activeRun?.status === "awaiting_approval",
        });
        if (signal.aborted || attempt !== recoveryCountRef.current) return SUPERSEDED;
        dispatch({ type: "historyLoaded", ...history });
        setHistoryState("ready");
        const wantedCancel = takeCancelRequest();
        stopRequestedRef.current = false;
        if (activeRunId === null) {
          incidentRef.current = false;
          return { kind: "idle", messages: history.messages };
        }
        dispatch({ type: "runAccepted", runId: activeRunId });
        // A paused run has no live stream to wait for: show it as waiting right away.
        if (activeRun?.status === "awaiting_approval") dispatch({ type: "pausedRunFound" });
        setAttachEpoch((epoch) => epoch + 1);
        if (wantedCancel) {
          stopRequestedRef.current = true;
          dispatch({ type: "stopRequested" });
          requestCancel(activeRunId);
        }
        return { kind: "attached", messages: history.messages };
      } catch (error) {
        if (signal.aborted || attempt !== recoveryCountRef.current) return SUPERSEDED;
        if (isConversationNotFound(error)) {
          // Not an incident to recover from: the conversation is gone, so the view says so.
          incidentRef.current = false;
          dispatch({ type: "reset" });
          setHistoryState("not_found");
          return FAILED;
        }
        if (latestHistoryState.current === "loading") {
          setHistoryState("error");
          return FAILED;
        }
        dispatch({ type: "streamLost", error: describeReloadableError(error) });
        return FAILED;
      }
    },
    [api, latestHistoryState, requestCancel, takeCancelRequest],
  );

  const continueRecovery = useCallback(
    (conversationId: string): void => {
      if (incidentRef.current) {
        dispatch({ type: "streamLost", error: CONNECTION_LOST_ERROR });
        return;
      }
      dispatch({ type: "reconnecting", value: true });
      void reloadAndReattach(conversationId);
    },
    [reloadAndReattach],
  );

  const recoverFromStreamTrouble = useCallback(
    (reason?: { readonly bufferGone: boolean }): void => {
      const conversationId = currentConversationId();
      // A send in flight replaces this run anyway, and a reload now would wipe its message.
      if (conversationId === null || sendInFlightRef.current) return;
      const targetRunId = latestState.current.run.runId;
      if (reason?.bufferGone !== true || targetRunId === null) {
        continueRecovery(conversationId);
        return;
      }
      // After a restart the server has no event buffer for a run that waits for the user's
      // approval. That is not a failure: ask for the stored run and stay attached if it waits.
      const { signal } = scopeRef.current;
      api.getRun(targetRunId, { signal }).then(
        (run) => {
          if (signal.aborted || latestState.current.run.runId !== targetRunId) return;
          if (run.status === "awaiting_approval") {
            incidentRef.current = false;
            dispatch({ type: "pausedRunFound" });
            return;
          }
          continueRecovery(conversationId);
        },
        () => {
          if (!signal.aborted) continueRecovery(conversationId);
        },
      );
    },
    [api, continueRecovery, currentConversationId, latestState],
  );

  /** A fresh scope and the flags that belonged to the old one. */
  const startNewScope = useCallback((): void => {
    scopeRef.current = new AbortController();
    recoveryCountRef.current += 1;
    incidentRef.current = false;
    sendInFlightRef.current = false;
    cancelWhenAcceptedRef.current = false;
    stopRequestedRef.current = false;
  }, []);

  // A conversation change starts over. The body, not a cleanup, does the aborting: a cleanup
  // would also run for the adoption below and kill the send that is creating the conversation.
  const { conversationId } = options;
  useEffect(() => {
    if (conversationId !== null && conversationId === adoptedIdRef.current) return;
    adoptedIdRef.current = null;
    scopeRef.current.abort();
    startNewScope();
    dispatch({ type: "reset" });
    if (conversationId === null) {
      setHistoryState("ready");
      return;
    }
    setHistoryState("loading");
    void reloadAndReattach(conversationId);
  }, [conversationId, reloadAndReattach, startNewScope]);

  // The cleanup of this effect aborts the scope, and effects can run again afterwards (Fast
  // Refresh, <Activity>) without the conversation changing. The adoption branch above then does
  // not start a scope, so one is started here: otherwise every later send would see an aborted signal.
  useEffect(() => {
    if (scopeRef.current.signal.aborted) startNewScope();
    return () => {
      scopeRef.current.abort();
    };
  }, [startNewScope]);

  const { runId } = state.run;
  useEffect(() => {
    if (runId === null) return;
    const controller = new AbortController();
    const batcher = createFrameBatcher((text) => {
      dispatch({ type: "deltaFlushed", text });
    }, latestOptions.current.scheduleFrame ?? defaultFrameScheduler);
    void followRun({
      api,
      runId,
      signal: controller.signal,
      batcher,
      dispatch,
      onEvent: () => {
        incidentRef.current = false;
      },
      onRecoverable: recoverFromStreamTrouble,
      onFatal: (error) => {
        dispatch({ type: "streamLost", error: describeReloadableError(error) });
      },
    });
    return () => {
      controller.abort();
      batcher.cancel();
    };
  }, [api, runId, attachEpoch, latestOptions, recoverFromStreamTrouble]);

  // The tool events carry facts only, so the argument and result previews come from the saved
  // messages, read once when a run that used tools has ended. A failure leaves the rows without
  // details: they are a convenience, not part of the answer.
  const { status: runStatus } = state.run;
  const hasLiveToolRows = state.messages.some((message) =>
    message.toolCalls?.some((call) => call.argumentsPreview === null),
  );
  useEffect(() => {
    const ended = runStatus === "completed" || runStatus === "failed" || runStatus === "cancelled";
    const id = currentConversationId();
    if (!ended || !hasLiveToolRows || id === null) return;
    // Captured now: a conversation switch aborts this scope, so a late answer is dropped.
    const { signal } = scopeRef.current;
    loadHistory(api, id, signal).then(
      ({ messages }) => {
        if (!signal.aborted) dispatch({ type: "toolDetailsLoaded", messages });
      },
      (error: unknown) => {
        if (signal.aborted) return;
        // Only the class of failure: an error message can carry user content.
        console.warn(
          "[anton] tool details not loaded:",
          error instanceof Error ? error.name : "UnknownError",
        );
      },
    );
  }, [api, currentConversationId, hasLiveToolRows, runStatus]);

  const send = useCallback(
    async (text: string): Promise<{ readonly accepted: boolean }> => {
      const { status } = latestState.current.run;
      const isBusy =
        status === "sending" || status === "streaming" || status === "awaiting_approval";
      // While history loads, its arrival would replace the optimistic message and the run.
      const historyBlocksSend =
        latestHistoryState.current === "loading" || latestHistoryState.current === "not_found";
      if (sendInFlightRef.current || isBusy || historyBlocksSend) return NOT_ACCEPTED;
      sendInFlightRef.current = true;
      cancelWhenAcceptedRef.current = false;
      stopRequestedRef.current = false;
      localKeyCountRef.current += 1;
      dispatch({
        type: "sendStarted",
        localKey: `local_${String(localKeyCountRef.current)}`,
        text,
      });
      const { signal } = scopeRef.current;
      try {
        const outcome = await submitMessage({
          api,
          conversationId: currentConversationId(),
          text,
          signal,
          onConversationCreated: (id) => {
            adoptedIdRef.current = id;
            latestOptions.current.onConversationCreated(id);
          },
        });
        switch (outcome.kind) {
          case "aborted":
            return NOT_ACCEPTED;
          case "failed":
            dispatch({ type: "sendRejected", error: outcome.error });
            return NOT_ACCEPTED;
          case "busy": {
            // Loading the history drops the optimistic message. The draft stays in the composer
            // because the answer in progress is the one to watch, not a second question.
            const reloaded = await reloadAndReattach(outcome.conversationId);
            // The other answer ended before we looked: nothing is attached to explain the refusal.
            if (reloaded.kind === "idle")
              dispatch({ type: "noticeShown", error: BUSY_ENDED_ERROR });
            return NOT_ACCEPTED;
          }
          case "maybeAccepted": {
            // The active run may belong to another tab, so it only counts as ours when the saved
            // conversation ends with the text we sent.
            const reloaded = await reloadAndReattach(outcome.conversationId);
            if (reloaded.kind !== "attached" && reloaded.kind !== "idle") return NOT_ACCEPTED;
            return lastUserText(reloaded.messages) === text.trim() ? ACCEPTED : NOT_ACCEPTED;
          }
          case "accepted":
            incidentRef.current = false;
            dispatch({ type: "runAccepted", runId: outcome.runId });
            if (takeCancelRequest()) requestCancel(outcome.runId);
            return ACCEPTED;
        }
      } finally {
        // A send of a conversation we already left must not release the new one's guard.
        if (scopeRef.current.signal === signal) sendInFlightRef.current = false;
      }
    },
    [
      api,
      currentConversationId,
      latestHistoryState,
      latestOptions,
      latestState,
      reloadAndReattach,
      requestCancel,
      takeCancelRequest,
    ],
  );

  const cancel = useCallback((): void => {
    const { status, runId: activeRunId } = latestState.current.run;
    if (stopRequestedRef.current) return;
    if (status === "sending") {
      stopRequestedRef.current = true;
      // The run id is not known yet: cancel the moment the server hands it over.
      cancelWhenAcceptedRef.current = true;
      dispatch({ type: "stopRequested" });
      return;
    }
    if ((status !== "streaming" && status !== "awaiting_approval") || activeRunId === null) return;
    stopRequestedRef.current = true;
    dispatch({ type: "stopRequested" });
    requestCancel(activeRunId);
  }, [latestState, requestCancel]);

  const retry = useCallback((): void => {
    const { lastSentText } = latestState.current.run;
    if (!canRetryRun(latestState.current) || lastSentText === null) return;
    void send(lastSentText);
  }, [latestState, send]);

  const reloadHistory = useCallback((): void => {
    const id = currentConversationId();
    // A reload would drop the message that is being sent.
    if (id === null || sendInFlightRef.current) return;
    setHistoryState((current) => (current === "error" ? "loading" : current));
    void reloadAndReattach(id);
  }, [currentConversationId, reloadAndReattach]);

  const isBusy =
    state.run.status === "sending" ||
    state.run.status === "streaming" ||
    state.run.status === "awaiting_approval";
  const sources = useRunSources(state.run.runId, state.run.status);

  return {
    messages: state.messages,
    status: state.run.status,
    sources,
    error: state.run.error,
    isStopping: state.run.isStopping,
    isReconnecting: state.run.isReconnecting,
    historyState,
    historyTrimmed: state.historyTrimmed,
    canRetry: canRetryRun(state),
    canSend: (historyState === "ready" || historyState === "error") && !isBusy,
    send,
    cancel,
    retry,
    reloadHistory,
  };
}

/**
 * A retry sends the text again as a new message (consecutive user messages are by design,
 * ADR-0015). Errors only say `retryable` when the message was provably not accepted or the run
 * itself failed with that flag, so a lost stream (message maybe answered) never offers it.
 */
function canRetryRun({ run }: ChatState): boolean {
  const settled = run.status === "failed" || run.status === "idle";
  return run.error?.retryable === true && settled && run.lastSentText !== null;
}
