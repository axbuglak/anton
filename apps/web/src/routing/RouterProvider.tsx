import { createContext, useContext, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { createRouteStore } from "./route-store.js";
import type { Navigate, RouteState, RouteStore } from "./route-store.js";

const RouteStoreContext = createContext<RouteStore | null>(null);

interface Props {
  /** Injected by tests. By default one store is created over `window` and the Vite base path. */
  readonly store?: RouteStore;
  readonly children: ReactNode;
}

export function RouterProvider({ store, children }: Props) {
  // Created once: a new store per render would drop the listeners and the navigation count.
  const [ownStore] = useState(() =>
    store === undefined ? createRouteStore(window, import.meta.env.BASE_URL) : null,
  );
  const active = store ?? ownStore;
  if (active === null) {
    throw new Error("RouterProvider has no store");
  }
  return <RouteStoreContext value={active}>{children}</RouteStoreContext>;
}

function useRouteStore(): RouteStore {
  const store = useContext(RouteStoreContext);
  if (store === null) {
    throw new Error("Routing hooks must be used inside <RouterProvider>");
  }
  return store;
}

export function useRoute(): RouteState {
  const store = useRouteStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useNavigate(): Navigate {
  return useRouteStore().navigate;
}

/** Builds the href of a route with the base path of the store. */
export function useHrefFor(): RouteStore["hrefFor"] {
  return useRouteStore().hrefFor;
}
