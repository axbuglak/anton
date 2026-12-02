import { useRef, type ReactElement } from "react";
import type { ToastController } from "../toast/toast-types.js";
import { ConversationList } from "./ConversationList.js";
import type { UseConversationListResult } from "./list-types.js";
import { NewConversationButton } from "./NewConversationButton.js";

export interface ConversationSidebarProps {
  readonly list: UseConversationListResult;
  readonly activeConversationId: string | null;
  readonly toasts: ToastController;
  /** Replace-navigates to home. */
  readonly onGoHome: () => void;
  /** Closes the drawer and focuses the composer. */
  readonly onSelect: () => void;
}

/**
 * The content of the shell's "Conversations" navigation, which already is the landmark: this
 * adds none.
 */
export function ConversationSidebar({
  list,
  activeConversationId,
  toasts,
  onGoHome,
  onSelect,
}: ConversationSidebarProps): ReactElement {
  const newConversationRef = useRef<HTMLDivElement>(null);
  const getFallbackFocus = (): HTMLElement | null =>
    newConversationRef.current?.querySelector("a") ?? null;

  return (
    <div className="conversation-sidebar">
      <div ref={newConversationRef}>
        <NewConversationButton onSelect={onSelect} />
      </div>
      <ConversationList
        list={list}
        activeConversationId={activeConversationId}
        toasts={toasts}
        onGoHome={onGoHome}
        onSelect={onSelect}
        getFallbackFocus={getFallbackFocus}
      />
    </div>
  );
}
