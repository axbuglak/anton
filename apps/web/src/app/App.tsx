import type { ApiClient } from "@anton/api-client";
import { useCallback, useState } from "react";
import { ChatController } from "../chat/ChatController.js";
import { ConnectionIndicator } from "../connection/ConnectionIndicator.js";
import { useConnectionStatus } from "../connection/use-connection-status.js";
import { AppShell } from "../layout/AppShell.js";
import { ApiProvider, useApiClient } from "./ApiProvider.js";
import { ErrorBoundary } from "./ErrorBoundary.js";

interface Props {
  /**
   * Must be pure: StrictMode and render retries may call it more than once. It may throw a
   * ConfigError, which the error boundary shows.
   */
  readonly createClient: () => ApiClient;
}

function Workspace() {
  const api = useApiClient();
  const probe = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      await api.getHealth({ signal });
    },
    [api],
  );
  const status = useConnectionStatus({ probe });

  return (
    <AppShell status={<ConnectionIndicator status={status} />}>
      <ChatController />
    </AppShell>
  );
}

function ConnectedApp({ createClient }: Props) {
  const [client] = useState(createClient);
  return (
    <ApiProvider client={client}>
      <Workspace />
    </ApiProvider>
  );
}

export function App({ createClient }: Props) {
  return (
    <ErrorBoundary>
      <ConnectedApp createClient={createClient} />
    </ErrorBoundary>
  );
}
