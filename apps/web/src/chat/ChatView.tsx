import { useEffect, useRef, type ReactElement, type ReactNode } from "react";
import { InlineApprovals } from "../approvals/InlineApprovals.js";
import type { ChatMessage, RunStatus } from "./chat-types.js";
import { Composer } from "./Composer.js";
import { MessageList } from "./MessageList.js";
import { RunAnnouncer } from "./RunAnnouncer.js";
import { RunNotice } from "./RunNotice.js";
import { useRun } from "./use-run.js";

export interface ChatViewProps {
  readonly conversationId: string | null;
  readonly onConversationCreated: (id: string) => void;
  /** Shown instead of the list and the composer when the server does not know the conversation. */
  readonly notFound?: ReactNode;
  /**
   * The conversation changed on the server: a message was accepted, or a run ended (completed,
   * failed or cancelled). Not called on mount, so opening a conversation does not refresh a list.
   */
  readonly onConversationActivity?: () => void;
  /**
   * Becomes the React key of the composer: a new key starts an empty draft. The parent changes it
   * when a person navigates, and keeps it when a conversation is only adopted after the first send.
   * ChatView itself is never keyed: a remount would end the live stream.
   */
  readonly composerKey?: number;
  /** True moves the focus into the composer (for example after "New conversation"). */
  readonly focusRequested?: boolean;
  /** Called once the focus request was served, so the requester can clear it. */
  readonly onFocusHandled?: () => void;
}

const COMPOSER_HINT = "Enter sends. Shift+Enter adds a new line.";
const TERMINAL_STATUSES: readonly RunStatus[] = ["completed", "failed", "cancelled"];

/** Calls `onActivity` when the status moves into a terminal one. The first render only records. */
function useTerminalTransition(status: RunStatus, onActivity: (() => void) | undefined): void {
  const previousStatusRef = useRef(status);
  const latestOnActivityRef = useRef(onActivity);
  useEffect(() => {
    latestOnActivityRef.current = onActivity;
  });
  useEffect(() => {
    const previous = previousStatusRef.current;
    previousStatusRef.current = status;
    if (previous !== status && TERMINAL_STATUSES.includes(status)) latestOnActivityRef.current?.();
  }, [status]);
}

/** Composes `useRun` with the list, notice, announcer and composer. Holds no state of its own. */
export function ChatView({
  conversationId,
  onConversationCreated,
  notFound,
  onConversationActivity,
  composerKey,
  focusRequested,
  onFocusHandled,
}: ChatViewProps): ReactElement {
  const run = useRun({ conversationId, onConversationCreated });
  const isBusy =
    run.status === "sending" || run.status === "streaming" || run.status === "awaiting_approval";
  useTerminalTransition(run.status, onConversationActivity);

  if (run.historyState === "not_found" && notFound !== undefined) {
    return <>{notFound}</>;
  }

  return (
    <section className="chat" aria-label="Chat">
      <MessageList
        messages={run.messages}
        busy={isBusy}
        historyState={run.historyState}
        historyTrimmed={run.historyTrimmed}
        sources={run.sources}
        onReloadHistory={() => {
          run.reloadHistory();
        }}
      />
      <InlineApprovals
        conversationId={conversationId}
        awaitingApproval={run.status === "awaiting_approval"}
      />
      <RunNotice
        error={run.error}
        isReconnecting={run.isReconnecting}
        canRetry={run.canRetry}
        onRetry={() => {
          run.retry();
        }}
        onReload={() => {
          run.reloadHistory();
        }}
      />
      <Composer
        key={composerKey}
        busy={isBusy}
        canSend={run.canSend}
        isLoadingHistory={run.historyState === "loading"}
        hasRunError={run.error !== null}
        isStopping={run.isStopping}
        onSend={async (text) => {
          const outcome = await run.send(text);
          if (outcome.accepted) onConversationActivity?.();
          return outcome;
        }}
        onCancel={() => {
          run.cancel();
        }}
        focusRequested={focusRequested ?? false}
        {...(onFocusHandled === undefined ? {} : { onFocusHandled })}
        hint={COMPOSER_HINT}
      />
      <RunAnnouncer status={run.status} failedToolCalls={countFailedToolCalls(run)} />
    </section>
  );
}

/** Counted only while a run is live or just ended: a reloaded history must not announce old failures. */
function countFailedToolCalls(run: {
  readonly status: RunStatus;
  readonly messages: readonly ChatMessage[];
}): number {
  if (run.status === "idle") return 0;
  return run.messages
    .flatMap((message) => message.toolCalls ?? [])
    .filter((call) => call.status === "failed" || call.status === "rejected").length;
}
