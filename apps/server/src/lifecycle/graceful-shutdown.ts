import type { Logger } from "../logging/logger.js";

export const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

const EXIT_CODE_CLEAN = 0;
const EXIT_CODE_FAILURE = 1;

export interface Closable {
  close(): Promise<unknown>;
}

/** `process` in production, an EventEmitter in tests. */
export interface SignalSource {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface ShutdownOptions {
  readonly server: Closable;
  readonly logger: Logger;
  readonly signals: SignalSource;
  readonly exit: (code: number) => void;
  readonly timeoutMs?: number;
}

/**
 * On the first SIGINT or SIGTERM, stop accepting connections, let in-flight requests finish,
 * then exit. A stuck close is cut off after the timeout. Listeners are `once`, so a second
 * Ctrl-C falls through to Node's default and kills the process.
 */
export function installShutdownHandlers(options: ShutdownOptions): void {
  const { server, logger, signals, exit, timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS } = options;
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "shutting down");

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs }, "shutdown timed out, forcing exit");
      exit(EXIT_CODE_FAILURE);
    }, timeoutMs);
    // The timer must never be the thing keeping the process alive.
    forceExit.unref();

    try {
      await server.close();
      clearTimeout(forceExit);
      logger.info({}, "shutdown complete");
      exit(EXIT_CODE_CLEAN);
    } catch (error) {
      clearTimeout(forceExit);
      logger.error({ err: error }, "shutdown failed");
      exit(EXIT_CODE_FAILURE);
    }
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    signals.once(signal, () => {
      void shutdown(signal);
    });
  }
}
