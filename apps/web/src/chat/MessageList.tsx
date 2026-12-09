import { useEffect, type ReactElement } from "react";
import type { ChatMessage, HistoryState } from "./chat-types.js";
import type { UsedSources } from "./use-run-sources.js";
import { MessageBubble } from "./MessageBubble.js";
import { useStickToBottom } from "./use-stick-to-bottom.js";

export interface MessageListProps {
  readonly messages: readonly ChatMessage[];
  readonly busy: boolean;
  readonly historyState: HistoryState;
  readonly historyTrimmed: boolean;
  /** What retrieval put into the last run, shown under its answer. Null when unknown or none. */
  readonly sources?: UsedSources | null;
  /** Offered when the history failed to load. */
  readonly onReloadHistory: () => void;
}

function contentVersionOf(messages: readonly ChatMessage[], historyState: HistoryState): string {
  const last = messages.at(-1);
  const toolState = last?.toolCalls?.map((call) => call.status).join(",") ?? "";
  return [
    historyState,
    messages.length,
    last?.status ?? "",
    last?.text.length ?? 0,
    toolState,
  ].join(":");
}

/** The generic "model is running" signal. It shows no reasoning: only that work is going on. */
function isAnswerStreaming(last: ChatMessage | undefined): boolean {
  return last?.role === "assistant" && last.status === "streaming" && last.text !== "";
}

function Placeholder({ children }: { readonly children: string }): ReactElement {
  return <p className="message-list__placeholder">{children}</p>;
}

function HistoryNotice({
  historyState,
  isEmpty,
  onReloadHistory,
}: {
  readonly historyState: HistoryState;
  readonly isEmpty: boolean;
  readonly onReloadHistory: () => void;
}): ReactElement | null {
  // not_found is shown by the screen around the list: nothing to add here.
  if (historyState === "not_found") return null;
  if (historyState === "loading") return <Placeholder>Loading conversation…</Placeholder>;
  if (historyState === "error") {
    return (
      <div className="message-list__placeholder" role="alert">
        <p>The conversation could not be loaded.</p>
        <button type="button" className="button" onClick={onReloadHistory}>
          Reload conversation
        </button>
      </div>
    );
  }
  return isEmpty ? <Placeholder>Start the conversation</Placeholder> : null;
}

export function MessageList({
  messages,
  busy,
  historyState,
  historyTrimmed,
  sources = null,
  onReloadHistory,
}: MessageListProps): ReactElement {
  const { scrollRef, contentRef, onScroll, isNearBottom, scrollToBottom } = useStickToBottom(
    contentVersionOf(messages, historyState),
    historyState === "loading",
  );

  // The button unmounts once the list is pinned: focus goes to the list so the keyboard is not dropped.
  const jumpToLatest = (): void => {
    scrollToBottom();
    scrollRef.current?.focus();
  };

  // Sending is an explicit "show me the answer": it sticks to the bottom even after scrolling up.
  // Only a message still being sent counts: a user message loaded from history must not scroll.
  const last = messages.at(-1);
  const lastKey = last?.key;
  const isSendingUserMessage = last?.role === "user" && last.status === "sending";
  useEffect(() => {
    if (isSendingUserMessage) scrollToBottom();
  }, [lastKey, isSendingUserMessage, scrollToBottom]);

  return (
    <div className="message-list-frame">
      {/* Focusable so keyboard users can scroll it. aria-live is off: RunAnnouncer speaks for it. */}
      <div
        ref={scrollRef}
        className="message-list"
        role="log"
        aria-live="off"
        aria-label="Conversation"
        aria-busy={busy}
        tabIndex={0}
        onScroll={onScroll}
      >
        <div ref={contentRef} className="message-list__content">
          {historyTrimmed && (
            <p className="message-list__trimmed muted">Some messages are not shown.</p>
          )}
          <HistoryNotice
            historyState={historyState}
            isEmpty={messages.length === 0}
            onReloadHistory={onReloadHistory}
          />
          {messages.map((message) => (
            <MessageBubble
              key={message.key}
              message={message}
              {...(sources?.messageId === message.key ? { sources: sources.items } : {})}
            />
          ))}
          {busy && !isAnswerStreaming(last) && (
            <p className="message-list__working">
              <span className="message-list__working-dot" aria-hidden="true" />
              Working…
            </p>
          )}
        </div>
      </div>
      {!isNearBottom && messages.length > 0 && (
        <button type="button" className="button message-list__jump" onClick={jumpToLatest}>
          Jump to latest
        </button>
      )}
    </div>
  );
}
