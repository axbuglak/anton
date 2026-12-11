import type { ReactElement } from "react";
import { TasksPage } from "../tasks/TasksPage.js";
import { IntegrationsPage } from "../integrations/IntegrationsPage.js";
import { SessionsPage } from "../auth/SessionsPage.js";
import { AuditPage } from "../audit/AuditPage.js";
import { ApprovalsPage } from "../approvals/ApprovalsPage.js";
import { MemoryPage } from "../memory/MemoryPage.js";
import { ChatView } from "../chat/ChatView.js";
import { useLatestRef } from "../chat/use-latest-ref.js";
import { useNavigate, useRoute } from "../routing/RouterProvider.js";
import { useFocusRequest } from "./composer-focus.js";
import { ConversationNotFound } from "./ConversationNotFound.js";

export interface RoutedChatProps {
  /** The conversation changed on the server (created, message accepted, run ended): refresh the list. */
  readonly onConversationActivity: () => void;
}

/**
 * The route is the source of truth for the open conversation. The first message at home creates
 * a conversation, and the URL is then replaced with `/c/:id` while the stream keeps running:
 * ChatView is never keyed by the id, and the composer key follows `navigationId`, which a
 * replace does not change (so the draft survives an adoption but not a person's navigation).
 */
export function RoutedChat({ onConversationActivity }: RoutedChatProps): ReactElement {
  const { route, navigationId } = useRoute();
  const navigate = useNavigate();
  const latestRoute = useLatestRef(route);
  const focusRequest = useFocusRequest();

  if (route.kind === "not_found") return <ConversationNotFound />;
  if (route.kind === "memory") return <MemoryPage />;
  if (route.kind === "approvals") return <ApprovalsPage />;
  if (route.kind === "audit") return <AuditPage />;
  if (route.kind === "sessions") return <SessionsPage />;
  if (route.kind === "integrations") return <IntegrationsPage />;
  if (route.kind === "tasks") return <TasksPage />;

  const handleConversationCreated = (id: string): void => {
    onConversationActivity();
    // A create that finishes after the person went elsewhere must not pull them back.
    if (latestRoute.current.kind !== "home") return;
    navigate({ kind: "conversation", id }, { replace: true });
  };

  return (
    <ChatView
      conversationId={route.kind === "conversation" ? route.id : null}
      onConversationCreated={handleConversationCreated}
      onConversationActivity={onConversationActivity}
      notFound={<ConversationNotFound />}
      composerKey={navigationId}
      focusRequested={focusRequest?.requested ?? false}
      {...(focusRequest === null ? {} : { onFocusHandled: focusRequest.markHandled })}
    />
  );
}
