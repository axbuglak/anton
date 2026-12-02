import type { ReactElement } from "react";
import { Link } from "../routing/Link.js";

export interface NewConversationButtonProps {
  /** Runs on every plain click, also when the app is already at home and nothing navigates. */
  readonly onSelect: () => void;
}

/** A real link to home that looks like a button, so it still opens in a new tab. */
export function NewConversationButton({ onSelect }: NewConversationButtonProps): ReactElement {
  return (
    <Link
      to={{ kind: "home" }}
      className="button button--primary conversation-sidebar__new"
      onNavigate={onSelect}
    >
      New conversation
    </Link>
  );
}
