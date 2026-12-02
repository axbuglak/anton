import { parseRoute, routePath } from "./route.js";
import type { AppRoute } from "./route.js";

export interface RouteState {
  readonly route: AppRoute;
  /** Counts pushes and popstates, not replaces: a replace refines the current entry. */
  readonly navigationId: number;
}

export type Navigate = (to: AppRoute, options?: { readonly replace?: boolean }) => void;

export type BrowserWindow = Pick<
  Window,
  "location" | "history" | "addEventListener" | "removeEventListener"
>;

export interface RouteStore {
  readonly getSnapshot: () => RouteState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly navigate: Navigate;
  /** The href of a route, with the base path. Links use it so they agree with the store. */
  readonly hrefFor: (route: AppRoute) => string;
}

function isSameRoute(a: AppRoute, b: AppRoute): boolean {
  if (a.kind === "conversation" && b.kind === "conversation") {
    return a.id === b.id;
  }
  return a.kind === b.kind;
}

// A same-origin absolute path made of plain segments: no scheme, no "//" host, no backslash.
const BASE_PATH_PATTERN = /^\/([^/\\]+\/)*$/;
const DOT_SEGMENT = /\/\.\.?\//;

/** Normalizes "/anton" to "/anton/" and rejects anything that is not a same-origin path. */
function checkedBasePath(basePath: string): string {
  const withSlash = basePath.endsWith("/") ? basePath : `${basePath}/`;
  if (
    !basePath.startsWith("/") ||
    !BASE_PATH_PATTERN.test(withSlash) ||
    DOT_SEGMENT.test(withSlash)
  ) {
    throw new Error(
      `Invalid base path ${JSON.stringify(basePath)}: expected an absolute path such as "/" or "/anton/".`,
    );
  }
  return withSlash;
}

/**
 * An external store over the History API, shaped for `useSyncExternalStore`. The snapshot object
 * only changes when the route does, so React does not re-render in a loop. The popstate listener
 * exists only while somebody is subscribed.
 */
export function createRouteStore(win: BrowserWindow, rawBasePath: string): RouteStore {
  const basePath = checkedBasePath(rawBasePath);
  const listeners = new Set<() => void>();
  let state: RouteState = { route: readRoute(), navigationId: 0 };

  function readRoute(): AppRoute {
    return parseRoute(win.location.pathname, basePath);
  }

  function update(route: AppRoute, countsAsNavigation: boolean): void {
    state = {
      route,
      navigationId: countsAsNavigation ? state.navigationId + 1 : state.navigationId,
    };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function syncWithLocation(): void {
    const route = readRoute();
    if (!isSameRoute(route, state.route)) {
      state = { route, navigationId: state.navigationId + 1 };
    }
  }

  const onPopState = (): void => {
    const route = readRoute();
    // A fragment navigation (the skip link) fires popstate without changing the route. Counting
    // it would remount the composer and wipe the draft.
    if (isSameRoute(route, state.route)) return;
    update(route, true);
  };

  const navigate: Navigate = (to, options) => {
    if (isSameRoute(to, readRoute())) {
      return;
    }
    const path = routePath(to, basePath);
    const replace = options?.replace === true;
    if (replace) {
      win.history.replaceState(null, "", path);
    } else {
      win.history.pushState(null, "", path);
    }
    update(readRoute(), !replace);
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      if (listeners.size === 0) {
        win.addEventListener("popstate", onPopState);
        // A popstate between the render and this subscription would otherwise be lost.
        syncWithLocation();
      }
      listeners.add(listener);
      return () => {
        if (!listeners.delete(listener)) {
          return;
        }
        if (listeners.size === 0) {
          win.removeEventListener("popstate", onPopState);
        }
      };
    },
    navigate,
    hrefFor: (route) => routePath(route, basePath),
  };
}
