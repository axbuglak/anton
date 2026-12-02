/** How long a toast stays, unless its request sets another time. */
export const TOAST_DURATION_MS = 6000;

export type ToastKind = "info" | "error";

export interface ToastRequest {
  readonly kind: ToastKind;
  readonly message: string;
  readonly action?: { readonly label: string; readonly run: () => void };
  readonly durationMs?: number;
  /**
   * Where focus goes when the toast closes while focus is still inside it (after Undo, Dismiss
   * or Escape). Without it, focus returns to the element that had it before it entered the
   * toast. Focus is never moved when the person already went elsewhere.
   */
  readonly restoreFocusTo?: () => HTMLElement | null;
}

/** What components receive to raise a toast, without access to the toast state. */
export interface ToastController {
  /**
   * Queues the toast and returns its id, or null when it was dropped because the queue is full
   * (see `MAX_QUEUED_TOASTS` and `MAX_QUEUED_ACTION_TOASTS`).
   */
  readonly show: (request: ToastRequest) => number | null;
}

export interface ActiveToast {
  readonly id: number;
  readonly kind: ToastKind;
  readonly message: string;
  readonly action?: { readonly label: string; readonly run: () => void };
  readonly durationMs: number;
  readonly restoreFocusTo?: () => HTMLElement | null;
}

export interface UseToastsResult {
  readonly current: ActiveToast | null;
  readonly controller: ToastController;
  readonly dismiss: () => void;
  /** Stops the timer while the pointer or focus is on the toast. */
  readonly pause: () => void;
  readonly resume: () => void;
}
