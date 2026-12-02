import { useEffect, useLayoutEffect, useRef, type FocusEvent, type ReactElement } from "react";
import type { ActiveToast, UseToastsResult } from "./toast-types.js";

export interface ToastRegionProps {
  readonly toasts: UseToastsResult;
}

/**
 * Renders the current toast and announces it. Place it outside the app shell so it stays visible
 * when the sidebar drawer closes.
 *
 * The live region has no `role`: the connection indicator owns `role="status"` and tests find it
 * by role. It is persistent (always in the DOM) because screen readers only announce changes to a
 * region that already exists. The visible toast is not a live region, so nothing is read twice.
 */
export function ToastRegion({ toasts }: ToastRegionProps): ReactElement {
  const { current } = toasts;
  return (
    <>
      <div className="visually-hidden" aria-live="polite" aria-atomic="true" data-toast-live>
        {/* Keyed by toast id: two equal messages in a row are still new text and get announced. */}
        {current === null ? null : <span key={current.id}>{announcementOf(current)}</span>}
      </div>
      {current === null ? null : <ToastItem key={current.id} toast={current} toasts={toasts} />}
    </>
  );
}

/** What a screen reader hears: the visible toast shows the kind and the action as markup. */
function announcementOf(toast: ActiveToast): string {
  const prefix = toast.kind === "error" ? "Error: " : "";
  const hint = toast.action === undefined ? "" : `. ${toast.action.label} available`;
  return `${prefix}${toast.message}${hint}`;
}

interface ToastItemProps {
  readonly toast: ActiveToast;
  readonly toasts: UseToastsResult;
}

/** Keyed by toast id, so hover and focus state never leaks from one toast to the next. */
function ToastItem({ toast, toasts }: ToastItemProps): ReactElement {
  const { dismiss, pause, resume } = toasts;
  const elementRef = useRef<HTMLDivElement>(null);
  const hovered = useRef(false);
  const focused = useRef(false);

  const { rememberFocusOrigin } = useRestoreFocusOnClose(elementRef, focused, toast.restoreFocusTo);

  // The countdown is held while either the pointer or the focus is on the toast.
  const syncPause = (): void => {
    if (hovered.current || focused.current) pause();
    else resume();
  };

  useEscapeToDismiss(elementRef, dismiss);

  const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    focused.current = false;
    syncPause();
  };

  const handleAction = (): void => {
    try {
      toast.action?.run();
    } finally {
      dismiss();
    }
  };

  return (
    <div
      ref={elementRef}
      className="toast"
      role="group"
      aria-label="Notification"
      data-kind={toast.kind}
      onPointerEnter={() => {
        hovered.current = true;
        syncPause();
      }}
      onPointerLeave={() => {
        hovered.current = false;
        syncPause();
      }}
      data-toast-id={toast.id}
      onFocus={(event) => {
        rememberFocusOrigin(event.relatedTarget);
        focused.current = true;
        syncPause();
      }}
      onBlur={handleBlur}
    >
      <p className="toast__message">
        {toast.kind === "error" ? <span className="visually-hidden">Error: </span> : null}
        {toast.message}
      </p>
      {toast.action === undefined ? null : (
        <button
          type="button"
          className="button toast__action"
          data-toast-action
          data-toast-id={toast.id}
          onClick={handleAction}
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        className="button toast__dismiss"
        aria-label="Dismiss notification"
        onClick={dismiss}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

/**
 * Escape closes the toast only while focus is inside it. Anywhere else the key belongs to
 * something else (the sidebar drawer, a menu, an input method), so it is left alone.
 */
function useEscapeToDismiss(
  elementRef: { readonly current: HTMLElement | null },
  dismiss: () => void,
): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (!elementRef.current?.contains(document.activeElement)) return;
      dismiss();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [elementRef, dismiss]);
}

/**
 * Gives focus back when the toast closes with focus inside it, so a keyboard user does not end
 * up on the page body after Undo, Dismiss or Escape. The target is the request's
 * `restoreFocusTo`, else the element that had focus before it moved into the toast. Nothing is
 * restored when the person already moved elsewhere. The cleanup runs as a layout effect because
 * the toast is still in the DOM then, so `document.activeElement` still points into it.
 * `focusInside` is the toast's own focus flag: it covers a browser that dropped the focus
 * (activeElement is the body) without a blur event.
 */
function useRestoreFocusOnClose(
  elementRef: { readonly current: HTMLElement | null },
  focusInside: { readonly current: boolean },
  restoreFocusTo: (() => HTMLElement | null) | undefined,
): { readonly rememberFocusOrigin: (origin: EventTarget | null) => void } {
  const origin = useRef<HTMLElement | null>(null);
  const restoreRef = useRef(restoreFocusTo);
  restoreRef.current = restoreFocusTo;

  useLayoutEffect(() => {
    const element = elementRef.current;
    return () => {
      const active = document.activeElement;
      const isInside = element?.contains(active) === true;
      // The flag is read when the toast closes, on purpose: it is the state at that moment.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const wasDropped = active === document.body && focusInside.current;
      if (!isInside && !wasDropped) return;
      const target = [restoreRef.current?.() ?? null, origin.current].find(
        (candidate) => candidate?.isConnected === true && element?.contains(candidate) !== true,
      );
      target?.focus();
    };
  }, [elementRef, focusInside]);

  const rememberFocusOrigin = (previous: EventTarget | null): void => {
    if (!focusInside.current && previous instanceof HTMLElement) origin.current = previous;
  };
  return { rememberFocusOrigin };
}
