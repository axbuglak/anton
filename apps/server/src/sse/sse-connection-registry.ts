export interface SseConnectionHandle {
  /** Idempotent. */
  release(): void;
}

export interface SseConnectionRegistry {
  /** Null when the registry is full or closed. `closeConnection` is called by `closeAll`. */
  tryAcquire(closeConnection: () => void): SseConnectionHandle | null;
  /** Closes every connection once and refuses new ones. For shutdown. */
  closeAll(): void;
  readonly size: number;
}

export interface SseConnectionRegistryOptions {
  readonly maxConnections: number;
  /** Receives a failure of a close callback. It never stops the other callbacks. */
  readonly onError?: (error: unknown) => void;
}

export function createSseConnectionRegistry(
  options: SseConnectionRegistryOptions,
): SseConnectionRegistry {
  const { maxConnections, onError } = options;
  const connections = new Set<() => void>();
  let closed = false;

  return {
    get size() {
      return connections.size;
    },
    tryAcquire(closeConnection) {
      if (closed || connections.size >= maxConnections) {
        return null;
      }
      // A fresh wrapper per slot, so the same callback can hold two slots.
      const entry = (): void => {
        closeConnection();
      };
      connections.add(entry);
      return {
        release() {
          connections.delete(entry);
        },
      };
    },
    closeAll() {
      closed = true;
      // Snapshot: a close callback usually releases its own slot.
      const snapshot = [...connections];
      connections.clear();
      for (const closeConnection of snapshot) {
        try {
          closeConnection();
        } catch (error) {
          onError?.(error);
        }
      }
    },
  };
}
