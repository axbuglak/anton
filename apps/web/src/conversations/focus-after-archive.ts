/**
 * The toast component marks its action button with `data-toast-action` and both the toast and
 * the button with `data-toast-id`. They are the only coupling between the sidebar and the toast:
 * the sidebar never imports toast code.
 */
const TOAST_ID_ATTRIBUTE = "data-toast-id";
const toastActionSelector = (toastId: number): string =>
  `[data-toast-action][${TOAST_ID_ATTRIBUTE}="${String(toastId)}"]`;

/** The toast renders after React's next commit, which can take a few frames. */
const MAX_WAIT_FRAMES = 30;

/** The row that takes the place of an archived one: the next link, else the previous one. */
export function findNeighbourLink(row: Element | null): HTMLElement | null {
  const neighbour = row?.nextElementSibling ?? row?.previousElementSibling ?? null;
  return neighbour?.querySelector("a") ?? null;
}

/**
 * Moves focus to the action button of toast `toastId` once it is in the DOM, so a keyboard user
 * can undo right away. Calls `fallback` instead when another toast is the visible one (a queued
 * toast cannot take focus, and must not take it later) or after a few frames without a toast.
 */
export function focusToastAction(toastId: number, fallback: () => void): void {
  let framesLeft = MAX_WAIT_FRAMES;
  const attempt = (): void => {
    const action = document.querySelector<HTMLElement>(toastActionSelector(toastId));
    if (action !== null) {
      action.focus();
      return;
    }
    const visibleToastId = document.querySelector(`[${TOAST_ID_ATTRIBUTE}]`);
    framesLeft -= 1;
    if (visibleToastId !== null || framesLeft <= 0) {
      fallback();
      return;
    }
    requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}
