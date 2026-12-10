import type { NotificationDto, NotificationStreamEvent } from "@anton/shared";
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

/** Enough for a glance. Older ones are one "Load older" away. */
const PAGE_SIZE = 20;
/** A bound on what the panel keeps in memory, however long the tab stays open. */
const MAX_KEPT = 200;

export interface Notifications {
  readonly items: readonly NotificationDto[];
  /** Null until the first list answer: a bell never shows an invented zero. */
  readonly unreadCount: number | null;
  /** True after the first list answer. A stream frame never sets it. */
  readonly loaded: boolean;
  /** The list or the live stream is not working: what is shown may be out of date. */
  readonly stale: boolean;
  /** The last read mark failed. Separate from freshness, and cleared by the next success. */
  readonly actionFailed: boolean;
  /** False at the keep-limit, even when the server has more: "Load older" would do nothing. */
  readonly hasMore: boolean;
  readonly refresh: () => void;
  /** Lists again and restarts a stream that ended (401, abandoned). */
  readonly retry: () => void;
  readonly loadOlder: () => void;
  readonly markRead: (id: string) => void;
  readonly markAllRead: () => void;
}

const NotificationsContext = createContext<Notifications | null>(null);

/** Null outside a provider (in a test): the bell then renders nothing. */
export function useNotifications(): Notifications | null {
  return useContext(NotificationsContext);
}

/** Newest first by `seq` (a repeat gets a new highest one). A higher `seq` wins for one id. */
export function mergeNotifications(
  base: readonly NotificationDto[],
  incoming: readonly NotificationDto[],
): readonly NotificationDto[] {
  const byId = new Map<string, NotificationDto>();
  for (const item of base) byId.set(item.id, item);
  for (const item of incoming) {
    const known = byId.get(item.id);
    // On equal seq the incoming one is the same state or newer (a read mark), so it wins.
    if (known === undefined || item.seq >= known.seq) byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => b.seq - a.seq).slice(0, MAX_KEPT);
}

export function applyStreamEvent(
  items: readonly NotificationDto[],
  event: NotificationStreamEvent,
): readonly NotificationDto[] {
  return mergeNotifications(items, [event.notification]);
}

/**
 * The server is the only source of truth. The list is fetched, then kept current by the live
 * stream, and fetched again whenever the stream reconnects (it has no replay). A list answer
 * that is not the newest request is dropped, and a stream frame that arrived while a list was
 * in flight is merged into the answer instead of being lost. Nothing is optimistic.
 */
export function NotificationsProvider({
  children,
}: {
  readonly children: ReactNode;
}): ReactElement {
  const api = useApiClient();
  const [items, setItems] = useState<readonly NotificationDto[]>([]);
  const [unreadCount, setUnreadCount] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [streamFailed, setStreamFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [serverHasMore, setServerHasMore] = useState(false);
  const [streamKey, setStreamKey] = useState(0);
  const controllerRef = useRef(new AbortController());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const requestRef = useRef(0);
  // Frames that arrived since the newest list request started.
  const sinceRequestRef = useRef<NotificationStreamEvent[]>([]);

  const refresh = useCallback((): void => {
    const { signal } = controllerRef.current;
    requestRef.current += 1;
    const mine = requestRef.current;
    sinceRequestRef.current = [];
    api
      .listNotifications({ limit: PAGE_SIZE, signal })
      .then((list) => {
        if (signal.aborted || mine !== requestRef.current) return;
        const frames = sinceRequestRef.current;
        sinceRequestRef.current = [];
        setItems(
          mergeNotifications(
            list.items,
            frames.map((frame) => frame.notification),
          ),
        );
        setUnreadCount(frames.at(-1)?.unreadCount ?? list.unreadCount);
        setServerHasMore(list.hasMore);
        setLoaded(true);
        setListFailed(false);
      })
      .catch(() => {
        if (!signal.aborted && mine === requestRef.current) setListFailed(true);
      });
  }, [api]);

  const loadOlder = useCallback((): void => {
    const { signal } = controllerRef.current;
    const oldest = itemsRef.current.at(-1);
    if (oldest === undefined) return;
    api
      .listNotifications({ limit: PAGE_SIZE, before: oldest.seq, signal })
      .then((list) => {
        if (signal.aborted) return;
        setItems((previous) => mergeNotifications(previous, list.items));
        setServerHasMore(list.hasMore);
        setListFailed(false);
      })
      .catch(() => {
        if (!signal.aborted) setListFailed(true);
      });
  }, [api]);

  const markRead = useCallback(
    (id: string): void => {
      const { signal } = controllerRef.current;
      api
        .markNotificationRead(id, { signal })
        .then((result) => {
          if (signal.aborted) return;
          setItems((previous) =>
            previous.map((item) => (item.id === id ? result.notification : item)),
          );
          setUnreadCount(result.unreadCount);
          setActionFailed(false);
        })
        .catch(() => {
          if (!signal.aborted) setActionFailed(true);
        });
    },
    [api],
  );

  const markAllRead = useCallback((): void => {
    const { signal } = controllerRef.current;
    api
      .markAllNotificationsRead({ signal })
      .then((result) => {
        if (signal.aborted) return;
        setItems((previous) => previous.map((item) => ({ ...item, read: true })));
        setUnreadCount(result.unreadCount);
        setActionFailed(false);
      })
      .catch(() => {
        if (!signal.aborted) setActionFailed(true);
      });
  }, [api]);

  const retry = useCallback((): void => {
    setStreamFailed(false);
    setStreamKey((value) => value + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    refresh();
    void (async () => {
      try {
        for await (const event of api.streamNotifications({
          signal: controller.signal,
          // No replay on the stream: catch up from the list after a drop.
          onReconnect: () => {
            refresh();
          },
        })) {
          sinceRequestRef.current.push(event);
          setItems((previous) => applyStreamEvent(previous, event));
          setUnreadCount(event.unreadCount);
        }
      } catch {
        // An abort on unmount is expected. Any other end (401, abandoned) flags the list as
        // possibly stale; `retry` starts a new stream. After a 401 the AuthGate shows the
        // pairing screen, which unmounts this provider, and pairing mounts a fresh one.
        if (!controller.signal.aborted) setStreamFailed(true);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [api, refresh, streamKey]);

  const value = useMemo(
    () => ({
      items,
      unreadCount,
      loaded,
      stale: listFailed || streamFailed,
      actionFailed,
      hasMore: serverHasMore && items.length < MAX_KEPT,
      refresh,
      retry: () => {
        retry();
        refresh();
      },
      loadOlder,
      markRead,
      markAllRead,
    }),
    [
      items,
      unreadCount,
      loaded,
      listFailed,
      streamFailed,
      actionFailed,
      serverHasMore,
      refresh,
      retry,
      loadOlder,
      markRead,
      markAllRead,
    ],
  );
  return <NotificationsContext value={value}>{children}</NotificationsContext>;
}
