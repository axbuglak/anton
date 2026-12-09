import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

type Announce = (message: string) => void;

const NOOP: Announce = () => undefined;
const AnnounceContext = createContext<Announce>(NOOP);

/** Panels outside a provider (in a test) announce nothing. */
export function useAnnounce(): Announce {
  return useContext(AnnounceContext);
}

/**
 * One polite live region for outcomes ("Confirmed", "3 results found"): one message per completed
 * action, never per keystroke or poll. Failures stay `role="alert"` where they happen. A counter
 * keys the text, so the same message twice in a row is announced twice.
 */
export function MemoryAnnouncer({ children }: { readonly children: ReactNode }): ReactElement {
  const [current, setCurrent] = useState({ count: 0, message: "" });
  const announce = useCallback((message: string): void => {
    setCurrent((previous) => ({ count: previous.count + 1, message }));
  }, []);
  return (
    <AnnounceContext value={announce}>
      {children}
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        <span key={current.count}>{current.message}</span>
      </div>
    </AnnounceContext>
  );
}
