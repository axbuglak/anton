import { useId, type ReactElement } from "react";
import type { ToastController } from "../toast/toast-types.js";
import { ConversationItem } from "./ConversationItem.js";
import type { UseConversationListResult } from "./list-types.js";

export interface ConversationListProps {
  readonly list: UseConversationListResult;
  readonly activeConversationId: string | null;
  readonly toasts: ToastController;
  readonly onGoHome: () => void;
  readonly onSelect: () => void;
  readonly getFallbackFocus: () => HTMLElement | null;
}

/** The loading, error and empty states are plain text: the page has one live region, the toast. */
export function ConversationList(props: ConversationListProps): ReactElement {
  const { list, activeConversationId, toasts, onGoHome, onSelect, getFallbackFocus } = props;

  if (list.status === "loading") {
    return (
      <div className="conversation-list" aria-busy="true">
        <p className="muted">Loading conversations…</p>
      </div>
    );
  }

  if (list.status === "error") {
    return (
      <div className="conversation-list">
        <p className="muted">Could not load conversations.</p>
        <button type="button" className="button" onClick={list.retry}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="conversation-list">
      {list.items.length === 0 ? (
        <p className="muted">No conversations yet</p>
      ) : (
        <ul className="conversation-list__items">
          {list.items.map((conversation) => (
            <ConversationItem
              key={conversation.id}
              conversation={conversation}
              isActive={conversation.id === activeConversationId}
              actions={list}
              toasts={toasts}
              onGoHome={onGoHome}
              onSelect={onSelect}
              getFallbackFocus={getFallbackFocus}
            />
          ))}
        </ul>
      )}
      {list.hasMore && <LoadMore list={list} />}
    </div>
  );
}

function LoadMore({ list }: { readonly list: UseConversationListResult }): ReactElement {
  const failureId = useId();
  return (
    <div className="conversation-list__more">
      {list.loadMoreFailed && (
        <p id={failureId} className="muted">
          Could not load more. Try again.
        </p>
      )}
      <button
        type="button"
        className="button"
        disabled={list.isLoadingMore}
        aria-describedby={list.loadMoreFailed ? failureId : undefined}
        onClick={list.loadMore}
      >
        {list.isLoadingMore ? "Loading…" : "Load more"}
      </button>
    </div>
  );
}
