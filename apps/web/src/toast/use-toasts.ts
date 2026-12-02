import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  TOAST_DURATION_MS,
  type ActiveToast,
  type ToastController,
  type ToastRequest,
  type UseToastsResult,
} from "./toast-types.js";

/**
 * Toasts without an action (the visible one included). A new one beyond this is dropped: the
 * earliest stay, so a burst of messages cannot push out what was raised first.
 */
export const MAX_QUEUED_TOASTS = 5;

/**
 * Toasts with an action, such as Undo, are counted apart and never dropped because of the
 * messages above: an archived conversation cannot be listed, so Undo is the only way back. This
 * hard ceiling only bounds memory. Beyond it `show` returns null.
 */
export const MAX_QUEUED_ACTION_TOASTS = 20;

export interface UseToastsOptions {
  readonly setTimer?: (callback: () => void, delayMs: number) => number;
  readonly clearTimer?: (handle: number) => void;
  readonly now?: () => number;
}

interface Clock {
  readonly setTimer: (callback: () => void, delayMs: number) => number;
  readonly clearTimer: (handle: number) => void;
  readonly now: () => number;
}

function resolveClock(options: UseToastsOptions | undefined): Clock {
  return {
    setTimer: options?.setTimer ?? ((callback, delayMs) => window.setTimeout(callback, delayMs)),
    clearTimer:
      options?.clearTimer ??
      ((handle) => {
        window.clearTimeout(handle);
      }),
    now: options?.now ?? (() => Date.now()),
  };
}

function toActiveToast(id: number, request: ToastRequest): ActiveToast {
  return {
    id,
    kind: request.kind,
    message: request.message,
    ...(request.action === undefined ? {} : { action: request.action }),
    durationMs: request.durationMs ?? TOAST_DURATION_MS,
    ...(request.restoreFocusTo === undefined ? {} : { restoreFocusTo: request.restoreFocusTo }),
  };
}

/** The queue with `toast` added, or null when the toast is dropped. The queue is never reordered. */
function enqueue(queue: readonly ActiveToast[], toast: ActiveToast): readonly ActiveToast[] | null {
  const hasAction = toast.action !== undefined;
  const sameKind = queue.filter((queued) => (queued.action !== undefined) === hasAction).length;
  const limit = hasAction ? MAX_QUEUED_ACTION_TOASTS : MAX_QUEUED_TOASTS;
  return sameKind >= limit ? null : [...queue, toast];
}

/**
 * FIFO toast queue with one visible toast. The countdown can be paused (hover, focus) and keeps
 * its remaining time. The timer functions and clock are read once, at the first render.
 */
export function useToasts(options?: UseToastsOptions): UseToastsResult {
  const [queue, setQueue] = useState<readonly ActiveToast[]>([]);
  // The source of truth for the queue: `show` must know synchronously whether it was accepted.
  const queueRef = useRef<readonly ActiveToast[]>([]);
  const nextId = useRef(1);
  const [clock] = useState(() => resolveClock(options));

  const timerHandle = useRef<number | null>(null);
  const runningToastId = useRef<number | null>(null);
  const remainingMs = useRef(0);
  const startedAt = useRef(0);

  const commit = useCallback((next: readonly ActiveToast[]): void => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  const removeToast = useCallback(
    (id: number): void => {
      if (queueRef.current[0]?.id === id) commit(queueRef.current.slice(1));
    },
    [commit],
  );

  const startCountdown = useCallback(
    (id: number): void => {
      startedAt.current = clock.now();
      timerHandle.current = clock.setTimer(() => {
        timerHandle.current = null;
        removeToast(id);
      }, remainingMs.current);
    },
    [clock, removeToast],
  );

  const stopCountdown = useCallback((): void => {
    if (timerHandle.current === null) return;
    clock.clearTimer(timerHandle.current);
    timerHandle.current = null;
  }, [clock]);

  const current = queue[0] ?? null;
  const currentId = current?.id ?? null;
  const currentDuration = current?.durationMs ?? 0;

  useEffect(() => {
    if (currentId === null) return;
    runningToastId.current = currentId;
    remainingMs.current = currentDuration;
    startCountdown(currentId);
    return () => {
      stopCountdown();
      runningToastId.current = null;
    };
  }, [currentId, currentDuration, startCountdown, stopCountdown]);

  const pause = useCallback((): void => {
    if (timerHandle.current === null) return;
    const elapsed = clock.now() - startedAt.current;
    remainingMs.current = Math.max(0, remainingMs.current - elapsed);
    stopCountdown();
  }, [clock, stopCountdown]);

  const resume = useCallback((): void => {
    if (runningToastId.current === null || timerHandle.current !== null) return;
    startCountdown(runningToastId.current);
  }, [startCountdown]);

  const dismiss = useCallback((): void => {
    if (queueRef.current.length === 0) return;
    commit(queueRef.current.slice(1));
  }, [commit]);

  const show = useCallback(
    (request: ToastRequest): number | null => {
      const toast = toActiveToast(nextId.current, request);
      const next = enqueue(queueRef.current, toast);
      if (next === null) return null;
      nextId.current += 1;
      commit(next);
      return toast.id;
    },
    [commit],
  );

  const controller = useMemo<ToastController>(() => ({ show }), [show]);

  return { current, controller, dismiss, pause, resume };
}
