import type { ApiClient } from "@anton/api-client";
import { useCallback, useState } from "react";
import { ApprovalBadge } from "../approvals/ApprovalBadge.js";
import { ApprovalsProvider } from "../approvals/ApprovalsProvider.js";
import { NotificationBell } from "../notifications/NotificationBell.js";
import { NotificationsProvider } from "../notifications/NotificationsProvider.js";
import { ComposerFocusProvider } from "../conversations/composer-focus.js";
import { RoutedChat } from "../conversations/RoutedChat.js";
import { useConversationList } from "../conversations/use-conversation-list.js";
import { WorkspaceSidebar } from "../conversations/WorkspaceSidebar.js";
import { ConnectionIndicator } from "../connection/ConnectionIndicator.js";
import { useConnectionStatus } from "../connection/use-connection-status.js";
import { InstallHint } from "../pwa/InstallHint.js";
import { OfflineBanner } from "../pwa/OfflineBanner.js";
import { AppShell } from "../layout/AppShell.js";
import { Link } from "../routing/Link.js";
import { RouterProvider, useRoute } from "../routing/RouterProvider.js";
import { ToastRegion } from "../toast/ToastRegion.js";
import { useToasts } from "../toast/use-toasts.js";
import { AuthGate, useAuthStatus } from "../auth/AuthGate.js";
import { useApiClient } from "./ApiProvider.js";
import { ErrorBoundary } from "./ErrorBoundary.js";

interface Props {
  /**
   * Must be pure: StrictMode and render retries may call it more than once. It may throw a
   * ConfigError, which the error boundary shows.
   */
  readonly createClient: () => ApiClient;
}

function KnowledgeLink() {
  const { route } = useRoute();
  return (
    <Link
      to={{ kind: "memory" }}
      className="button shell__link"
      aria-current={route.kind === "memory" ? "page" : undefined}
    >
      Knowledge
    </Link>
  );
}

function ActivityLink() {
  const { route } = useRoute();
  return (
    <Link
      to={{ kind: "audit" }}
      className="button shell__link"
      aria-current={route.kind === "audit" ? "page" : undefined}
    >
      Activity
    </Link>
  );
}

function IntegrationsLink() {
  const { route } = useRoute();
  return (
    <Link
      to={{ kind: "integrations" }}
      className="button shell__link"
      aria-current={route.kind === "integrations" ? "page" : undefined}
    >
      Integrations
    </Link>
  );
}

function TasksLink() {
  const { route } = useRoute();
  return (
    <Link
      to={{ kind: "tasks" }}
      className="button shell__link"
      aria-current={route.kind === "tasks" ? "page" : undefined}
    >
      Tasks
    </Link>
  );
}

/** Only shown when the server requires login: there are no sessions to manage in local dev. */
function SessionsLink() {
  const { route } = useRoute();
  const auth = useAuthStatus();
  if (auth === null || auth.mode !== "required") return null;
  return (
    <Link
      to={{ kind: "sessions" }}
      className="button shell__link"
      aria-current={route.kind === "sessions" ? "page" : undefined}
    >
      Sessions
    </Link>
  );
}

/**
 * Owns the conversation list and the toasts above the shell, so both survive the drawer closing
 * and the chat reporting activity can refresh the list.
 */
function Workspace() {
  const api = useApiClient();
  const probe = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      await api.getHealth({ signal });
    },
    [api],
  );
  const status = useConnectionStatus({ probe });
  const list = useConversationList();
  const toasts = useToasts();

  return (
    <ComposerFocusProvider>
      <AppShell
        status={<ConnectionIndicator status={status} />}
        banner={
          <>
            <OfflineBanner status={status} />
            <InstallHint />
          </>
        }
        headerNav={
          <>
            <NotificationBell />
            <ApprovalBadge />
            <KnowledgeLink />
            <ActivityLink />
            <TasksLink />
            <IntegrationsLink />
            <SessionsLink />
          </>
        }
        sidebar={({ closeSidebar }) => (
          <WorkspaceSidebar list={list} toasts={toasts.controller} closeSidebar={closeSidebar} />
        )}
      >
        <RoutedChat onConversationActivity={list.refresh} />
      </AppShell>
      {/*
        Outside the shell, so a toast stays visible when the drawer closes. After it, so the
        skip link stays the first stop in the tab order (the toast is position: fixed).
      */}
      <ToastRegion toasts={toasts} />
    </ComposerFocusProvider>
  );
}

function RoutedWorkspace() {
  return (
    <RouterProvider>
      <ApprovalsProvider>
        <NotificationsProvider>
          <Workspace />
        </NotificationsProvider>
      </ApprovalsProvider>
    </RouterProvider>
  );
}

function ConnectedApp({ createClient }: Props) {
  const [client] = useState(createClient);
  return (
    <AuthGate client={client}>
      <RoutedWorkspace />
    </AuthGate>
  );
}

export function App({ createClient }: Props) {
  return (
    <ErrorBoundary>
      <ConnectedApp createClient={createClient} />
    </ErrorBoundary>
  );
}
