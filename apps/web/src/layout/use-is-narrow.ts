import { useCallback, useSyncExternalStore } from "react";

// Keep in sync with the max-width media query in styles/shell.css. The fractional value avoids
// both queries matching at exactly 720px.
export const NARROW_QUERY = "(max-width: 719.98px)";

type MatchMedia = (query: string) => MediaQueryList;

// A stable wrapper, so the default keeps one identity across renders and the subscription is not
// recreated every time. It looks the global up per call, which lets a test stub it.
const windowMatchMedia: MatchMedia = (query) => globalThis.matchMedia(query);

// jsdom has no matchMedia: its absence means "not narrow" instead of an error.
const defaultMatchMedia = (): MatchMedia | undefined =>
  typeof globalThis.matchMedia === "function" ? windowMatchMedia : undefined;

/** True while the viewport is below the sidebar breakpoint. `matchMedia` is injectable for tests. */
export function useIsNarrow(matchMedia: MatchMedia | undefined = defaultMatchMedia()): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const query = matchMedia?.(NARROW_QUERY);
      query?.addEventListener("change", onChange);
      return () => {
        query?.removeEventListener("change", onChange);
      };
    },
    [matchMedia],
  );
  return useSyncExternalStore(subscribe, () => matchMedia?.(NARROW_QUERY).matches ?? false);
}
