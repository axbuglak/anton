import { render } from "@testing-library/react";
import type { RenderResult } from "@testing-library/react";
import type { ReactElement } from "react";
import { RouterProvider } from "../routing/RouterProvider.js";
import { createRouteStore } from "../routing/route-store.js";
import type { RouteStore } from "../routing/route-store.js";

interface RouterRenderOptions {
  /** Where the jsdom location starts. Defaults to home. */
  readonly path?: string;
  readonly basePath?: string;
}

export interface RouterRenderResult extends RenderResult {
  readonly store: RouteStore;
}

/**
 * Renders `ui` inside a RouterProvider over the jsdom window, starting at `path`. The history
 * is the real one, so tests can assert on `window.location` and `history.length`.
 */
export function renderWithRouter(
  ui: ReactElement,
  { path = "/", basePath = "/" }: RouterRenderOptions = {},
): RouterRenderResult {
  window.history.replaceState(null, "", path);
  const store = createRouteStore(window, basePath);
  const result = render(<RouterProvider store={store}>{ui}</RouterProvider>);
  return { ...result, store };
}
