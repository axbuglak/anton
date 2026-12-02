import type { ConversationDto } from "@anton/shared";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from "react";
import { useLatestRef } from "../chat/use-latest-ref.js";
import { Link } from "../routing/Link.js";
import type { ToastController } from "../toast/toast-types.js";
import { findNeighbourLink, focusToastAction } from "./focus-after-archive.js";
import type { ActionResult, UseConversationListResult } from "./list-types.js";
import { RenameField, type RenameOutcome } from "./RenameField.js";
import { hasVisibleCharacters } from "./title-text.js";

export interface ConversationItemProps {
  readonly conversation: ConversationDto;
  readonly isActive: boolean;
  readonly actions: Pick<UseConversationListResult, "rename" | "archive" | "restore">;
  readonly toasts: ToastController;
  /** Replace-navigates to home, used when the open conversation is archived. */
  readonly onGoHome: () => void;
  /** Closes the drawer and focuses the composer after the user picked a conversation. */
  readonly onSelect: () => void;
  /** Where focus goes when archiving leaves no neighbouring row. */
  readonly getFallbackFocus: () => HTMLElement | null;
}

const UNTITLED = "Untitled conversation";
const RENAME_KEY = "F2";
const KEYBOARD_CLICK_DETAIL = 0;

const MESSAGE = {
  archived: "Conversation archived",
  archiveFailed: "Could not archive the conversation.",
  restoreFailed: "Could not restore the conversation.",
  renameFailed: "Could not rename the conversation.",
} as const;

export function ConversationItem({
  conversation,
  isActive,
  actions,
  toasts,
  onGoHome,
  onSelect,
  getFallbackFocus,
}: ConversationItemProps): ReactElement {
  const { id, title, activeRunId } = conversation;
  // A title of only invisible characters looks empty, so it gets the placeholder too.
  const displayTitle = hasVisibleCharacters(title) ? title : UNTITLED;
  const [isRenaming, setIsRenaming] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  const returnFocusRef = useRef(false);
  // The route can change while the archive request runs: the decision to go home reads the
  // current value, not the one from the click.
  const isActiveRef = useLatestRef(isActive);

  // The link is not rendered while renaming, so focus can only go back once it exists again.
  useEffect(() => {
    if (isRenaming || !returnFocusRef.current) return;
    returnFocusRef.current = false;
    rowRef.current?.querySelector("a")?.focus();
  }, [isRenaming]);

  // Disables the row's buttons until the request settles, so a double click sends one request.
  const trackPending = async (request: Promise<ActionResult>): Promise<ActionResult> => {
    setIsPending(true);
    try {
      return await request;
    } finally {
      setIsPending(false);
    }
  };

  const handleRenameFinish = (outcome: RenameOutcome, returnFocus: boolean): void => {
    returnFocusRef.current = returnFocus;
    setIsRenaming(false);
    if (outcome.kind === "cancel") return;
    void trackPending(actions.rename(id, outcome.title)).then((result) => {
      if (!result.ok) toasts.show({ kind: "error", message: result.message });
    });
  };

  const undoArchive = (): void => {
    void actions.restore(id).then((result) => {
      if (!result.ok) toasts.show({ kind: "error", message: MESSAGE.restoreFailed });
    });
  };

  const handleArchive = async (event: MouseEvent<HTMLButtonElement>): Promise<void> => {
    const isKeyboardClick = event.detail === KEYBOARD_CLICK_DETAIL;
    // Read before the row leaves the DOM.
    const neighbour = findNeighbourLink(rowRef.current) ?? getFallbackFocus();
    const result = await trackPending(actions.archive(id));
    if (!result.ok) {
      toasts.show({ kind: "error", message: MESSAGE.archiveFailed });
      return;
    }
    if (isActiveRef.current) onGoHome();
    const focusNeighbour = (): void => {
      neighbour?.focus();
    };
    // The neighbour can be gone by the time the toast closes (a refresh), so the fallback is
    // looked up again.
    const toastId = toasts.show({
      kind: "info",
      message: MESSAGE.archived,
      action: { label: "Undo", run: undoArchive },
      restoreFocusTo: () => (neighbour?.isConnected === true ? neighbour : getFallbackFocus()),
    });
    // A null id means the toast queue was full: the archive stands, but there is no Undo to show.
    if (isKeyboardClick && toastId !== null) {
      focusToastAction(toastId, focusNeighbour);
    } else {
      focusNeighbour();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLLIElement>): void => {
    if (event.key !== RENAME_KEY || isPending) return;
    if (!(event.target instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    setIsRenaming(true);
  };

  return (
    <li
      ref={rowRef}
      className="conversation-item"
      data-active={isActive}
      aria-busy={isPending}
      onKeyDown={handleKeyDown}
    >
      {isRenaming ? (
        <RenameField initialTitle={title} onFinish={handleRenameFinish} />
      ) : (
        <>
          <Link
            to={{ kind: "conversation", id }}
            className="conversation-item__link"
            title={displayTitle}
            aria-current={isActive ? "page" : undefined}
            onNavigate={onSelect}
          >
            {/* <bdi> isolates the title: a right-to-left override in it cannot reorder the text around it. */}
            <span className="conversation-item__title">
              <bdi>{displayTitle}</bdi>
            </span>
            {activeRunId !== null && (
              <span className="conversation-item__activity">Answering…</span>
            )}
          </Link>
          <div className="conversation-item__actions">
            <button
              type="button"
              className="conversation-item__action"
              aria-label={`Rename conversation: ${displayTitle}`}
              title="Rename"
              disabled={isPending}
              onClick={() => {
                setIsRenaming(true);
              }}
            >
              <span aria-hidden="true">✎</span>
            </button>
            <button
              type="button"
              className="conversation-item__action"
              aria-label={`Archive conversation: ${displayTitle}`}
              title="Archive"
              disabled={isPending}
              onClick={(event) => void handleArchive(event)}
            >
              <span aria-hidden="true">⤓</span>
            </button>
          </div>
        </>
      )}
    </li>
  );
}
