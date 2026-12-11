/**
 * The slice of a WebSocket the client uses. The real one is Node's global `WebSocket` (undici, no
 * new dependency); tests inject a fake. Handlers are registered once, right after creation.
 */
export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
  onOpen(listener: () => void): void;
  /** Text frames arrive as strings. Anything else is passed through for the client to refuse. */
  onMessage(listener: (data: unknown) => void): void;
  onClose(listener: () => void): void;
  onError(listener: () => void): void;
}

export type SocketFactory = (url: string) => SocketLike;

/**
 * Node's global WebSocket. It does not follow redirects (a non-101 handshake answer fails the
 * connection), so the token can only ever reach the configured host. It is constructed with the
 * URL alone: no headers, no cookies, no extra protocols.
 */
export function createNativeSocket(url: string): SocketLike {
  const socket = new WebSocket(url);
  return {
    send: (data) => {
      socket.send(data);
    },
    close: (code) => {
      // close() throws for any code but 1000 and 3000-4999.
      const valid = code === 1000 || (code !== undefined && code >= 3000 && code <= 4999);
      socket.close(valid ? code : 1000);
    },
    onOpen: (listener) => {
      socket.addEventListener("open", () => {
        listener();
      });
    },
    onMessage: (listener) => {
      socket.addEventListener("message", (event) => {
        listener(event.data);
      });
    },
    onClose: (listener) => {
      socket.addEventListener("close", () => {
        listener();
      });
    },
    onError: (listener) => {
      socket.addEventListener("error", () => {
        listener();
      });
    },
  };
}

/** Timers behind an interface, so reconnect backoff and request timeouts run on a fake clock. */
export interface Scheduler {
  /** Runs `task` once after `ms`. Returns the cancel function. */
  after(ms: number, task: () => void): () => void;
}

export const systemScheduler: Scheduler = {
  after: (ms, task) => {
    const timer = setTimeout(task, ms);
    timer.unref();
    return () => {
      clearTimeout(timer);
    };
  },
};
