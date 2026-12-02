import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

/** What the chat reads: a pending request and the way to say it was served. */
export interface FocusRequest {
  readonly requested: boolean;
  readonly markHandled: () => void;
}

interface ComposerFocusValue {
  readonly request: FocusRequest;
  readonly focusComposer: () => void;
}

const ComposerFocusContext = createContext<ComposerFocusValue | null>(null);

/**
 * Lets the sidebar ("New conversation" while already at home, so nothing navigates and nothing
 * remounts the composer) ask the chat to take the focus. Wrap the shell and the chat in it.
 */
export function ComposerFocusProvider({ children }: { readonly children: ReactNode }) {
  const [requested, setRequested] = useState(false);
  const focusComposer = useCallback((): void => {
    setRequested(true);
  }, []);
  const markHandled = useCallback((): void => {
    setRequested(false);
  }, []);
  const value = useMemo(
    () => ({ request: { requested, markHandled }, focusComposer }),
    [requested, markHandled, focusComposer],
  );
  return <ComposerFocusContext value={value}>{children}</ComposerFocusContext>;
}

/** For the sidebar: returns the function that asks the composer for focus. */
export function useFocusComposer(): () => void {
  const value = useContext(ComposerFocusContext);
  if (value === null) {
    throw new Error("useFocusComposer must be used inside <ComposerFocusProvider>");
  }
  return value.focusComposer;
}

/** For the chat: null without a provider, so it also renders on its own. */
export function useFocusRequest(): FocusRequest | null {
  return useContext(ComposerFocusContext)?.request ?? null;
}
