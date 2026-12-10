import type { ApprovalDto } from "@anton/shared";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useApiClient } from "../app/ApiProvider.js";

export const APPROVALS_POLL_MS = 5000;

export interface PendingApprovals {
  readonly items: readonly ApprovalDto[];
  /** False until the first answer, so a badge never shows a made-up zero. */
  readonly loaded: boolean;
  /** The last refresh failed: the list may be out of date. */
  readonly failed: boolean;
  /** More pending approvals exist than the list holds. */
  readonly hasMore: boolean;
  readonly refresh: () => void;
}

const ApprovalsContext = createContext<PendingApprovals | null>(null);

/** Null outside a provider (in a test): the badge and the inline cards then render nothing. */
export function usePendingApprovals(): PendingApprovals | null {
  return useContext(ApprovalsContext);
}

/**
 * Polls the pending list. The server is the only source: nothing here is optimistic. A failed
 * poll keeps the last answer and tries again on the next tick.
 */
export function ApprovalsProvider({
  children,
  pollMs = APPROVALS_POLL_MS,
}: {
  readonly children: ReactNode;
  readonly pollMs?: number;
}): ReactElement {
  const api = useApiClient();
  const [items, setItems] = useState<readonly ApprovalDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const inFlightRef = useRef(false);
  const controllerRef = useRef(new AbortController());

  // A tick is skipped while a request is out, so a slow answer cannot be aborted by the next tick
  // forever. Only unmounting aborts.
  const refresh = useCallback((): void => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const { signal } = controllerRef.current;
    api
      .listApprovals({ status: "pending", signal })
      .then((list) => {
        if (signal.aborted) return;
        setItems(list.items);
        setHasMore(list.hasMore);
        setLoaded(true);
        setFailed(false);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      })
      .finally(() => {
        inFlightRef.current = false;
      });
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    refresh();
    const timer = setInterval(refresh, pollMs);
    return () => {
      clearInterval(timer);
      controller.abort();
      inFlightRef.current = false;
    };
  }, [refresh, pollMs]);

  const value = useMemo(
    () => ({ items, loaded, failed, hasMore, refresh }),
    [items, loaded, failed, hasMore, refresh],
  );
  return <ApprovalsContext value={value}>{children}</ApprovalsContext>;
}
