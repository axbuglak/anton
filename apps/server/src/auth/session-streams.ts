import type { ServerResponse } from "node:http";

/**
 * Open responses by session, so revoking a session ends its open event streams at once instead of
 * only on the next request. Entries leave the map when the response closes.
 */
export interface SessionStreams {
  /**
   * `endsAtMs` is when the session ends by expiry or idleness: the response is destroyed then,
   * so an open stream cannot outlive its session.
   */
  register(sessionId: string, response: ServerResponse, endsAtMs?: number): void;
  /** Destroys the open responses of a session, except `keep` (the request that revoked it). */
  closeSession(sessionId: string, keep?: ServerResponse): void;
}

// setTimeout overflows (and fires at once) above 2^31 - 1 ms.
const MAX_TIMER_MS = 2_147_483_647;

export interface SessionStreamsOptions {
  readonly nowMs?: () => number;
  /** Injected so tests need no real waiting. The timer must not keep the process alive. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export function createSessionStreams(options: SessionStreamsOptions = {}): SessionStreams {
  const nowMs = options.nowMs ?? (() => Date.now());
  const setTimer =
    options.setTimer ??
    ((callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      handle.unref();
      return handle;
    });
  const clearTimer =
    options.clearTimer ??
    ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  const bySession = new Map<string, Set<ServerResponse>>();
  return {
    register(sessionId, response, endsAtMs) {
      if (endsAtMs !== undefined) {
        const arm = (): unknown =>
          setTimer(
            () => {
              if (nowMs() >= endsAtMs) response.destroy();
              else timer = arm();
            },
            Math.min(Math.max(endsAtMs - nowMs(), 0), MAX_TIMER_MS),
          );
        let timer = arm();
        response.once("close", () => {
          clearTimer(timer);
        });
      }
      let open = bySession.get(sessionId);
      if (open === undefined) {
        open = new Set();
        bySession.set(sessionId, open);
      }
      const set = open;
      set.add(response);
      response.once("close", () => {
        set.delete(response);
        if (set.size === 0 && bySession.get(sessionId) === set) bySession.delete(sessionId);
      });
    },
    closeSession(sessionId, keep) {
      const open = bySession.get(sessionId);
      if (open === undefined) return;
      for (const response of [...open]) {
        if (response !== keep) response.destroy();
      }
    },
  };
}
