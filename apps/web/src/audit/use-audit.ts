import type { AuditEventDto } from "@anton/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";

export const AUDIT_PAGE_SIZE = 50;

export interface AuditState {
  readonly status: "loading" | "ready" | "failed";
  readonly items: readonly AuditEventDto[];
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  loadMore(): void;
  retry(): void;
}

/** Newest first. The first page loads on mount, "Load more" follows the server cursor. */
export function useAudit(filter: { readonly runId?: string; readonly type?: string }): AuditState {
  const api = useApiClient();
  const [items, setItems] = useState<readonly AuditEventDto[]>([]);
  const [status, setStatus] = useState<AuditState["status"]>("loading");
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const cursor = useRef<string | null>(null);
  const generation = useRef(0);
  const { runId, type } = filter;

  const load = useCallback(
    (append: boolean) => {
      const mine = ++generation.current;
      if (append) setLoadingMore(true);
      else setStatus("loading");
      api
        .listAudit({
          limit: AUDIT_PAGE_SIZE,
          order: "desc",
          ...(runId === undefined ? {} : { runId }),
          ...(type === undefined ? {} : { type }),
          ...(append && cursor.current !== null ? { cursor: cursor.current } : {}),
        })
        .then((page) => {
          if (mine !== generation.current) return;
          cursor.current = page.nextCursor;
          setItems((previous) => (append ? [...previous, ...page.items] : page.items));
          setHasMore(page.hasMore);
          setStatus("ready");
          setLoadingMore(false);
        })
        .catch(() => {
          if (mine !== generation.current) return;
          setStatus("failed");
          setLoadingMore(false);
        });
    },
    [api, runId, type],
  );

  useEffect(() => {
    cursor.current = null;
    load(false);
    return () => {
      generation.current += 1;
    };
  }, [load]);

  return {
    status,
    items,
    hasMore,
    loadingMore,
    loadMore: () => {
      load(true);
    },
    retry: () => {
      cursor.current = null;
      load(false);
    },
  };
}
