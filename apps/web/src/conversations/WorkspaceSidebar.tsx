import type { ReactElement } from "react";
import { useNavigate, useRoute } from "../routing/RouterProvider.js";
import type { ToastController } from "../toast/toast-types.js";
import { useFocusComposer } from "./composer-focus.js";
import { ConversationSidebar } from "./ConversationSidebar.js";
import type { UseConversationListResult } from "./list-types.js";

export interface WorkspaceSidebarProps {
  /** Owned by the workspace, above the drawer, so its state survives opening and closing it. */
  readonly list: UseConversationListResult;
  readonly toasts: ToastController;
  /** The shell's drawer control: a no-op on wide layouts. */
  readonly closeSidebar: () => void;
}

/**
 * Connects the sidebar to the route and the composer: the active row follows the URL, and
 * picking a conversation closes the drawer and asks the chat for the focus.
 */
export function WorkspaceSidebar({
  list,
  toasts,
  closeSidebar,
}: WorkspaceSidebarProps): ReactElement {
  const { route } = useRoute();
  const navigate = useNavigate();
  const focusComposer = useFocusComposer();

  return (
    <ConversationSidebar
      list={list}
      activeConversationId={route.kind === "conversation" ? route.id : null}
      toasts={toasts}
      onGoHome={() => {
        navigate({ kind: "home" }, { replace: true });
      }}
      onSelect={() => {
        closeSidebar();
        focusComposer();
      }}
    />
  );
}
