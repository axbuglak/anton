import type { ReactElement } from "react";
import { Composer } from "./Composer.js";
import { MessageList } from "./MessageList.js";
import { RunAnnouncer } from "./RunAnnouncer.js";
import { RunNotice } from "./RunNotice.js";
import { useRun } from "./use-run.js";

export interface ChatViewProps {
  readonly conversationId: string | null;
  readonly onConversationCreated: (id: string) => void;
}

const COMPOSER_HINT = "Enter sends. Shift+Enter adds a new line.";

/** Composes `useRun` with the list, notice, announcer and composer. Holds no state of its own. */
export function ChatView({ conversationId, onConversationCreated }: ChatViewProps): ReactElement {
  const run = useRun({ conversationId, onConversationCreated });
  const isBusy = run.status === "sending" || run.status === "streaming";

  return (
    <section className="chat" aria-label="Chat">
      <MessageList
        messages={run.messages}
        busy={isBusy}
        historyState={run.historyState}
        historyTrimmed={run.historyTrimmed}
        onReloadHistory={() => {
          run.reloadHistory();
        }}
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
        busy={isBusy}
        canSend={run.canSend}
        isLoadingHistory={run.historyState === "loading"}
        hasRunError={run.error !== null}
        isStopping={run.isStopping}
        onSend={(text) => run.send(text)}
        onCancel={() => {
          run.cancel();
        }}
        hint={COMPOSER_HINT}
      />
      <RunAnnouncer status={run.status} />
    </section>
  );
}
