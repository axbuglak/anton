import type { ApiClient } from "@anton/api-client";
import { createContext, useContext, type ReactNode } from "react";

const ApiContext = createContext<ApiClient | null>(null);

export function ApiProvider({
  client,
  children,
}: {
  readonly client: ApiClient;
  readonly children: ReactNode;
}) {
  return <ApiContext value={client}>{children}</ApiContext>;
}

export function useApiClient(): ApiClient {
  const client = useContext(ApiContext);
  if (client === null) {
    throw new Error("useApiClient must be used inside <ApiProvider>");
  }
  return client;
}
