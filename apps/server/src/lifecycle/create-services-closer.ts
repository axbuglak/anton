import type { Closable } from "./graceful-shutdown.js";

/**
 * Stops the HTTP server first so no new request can start a run, then lets the services
 * (active runs, event bus) finish. The services shut down even when the server fails to close.
 */
export function createServicesCloser(
  app: Closable,
  services: { shutdown(): Promise<void> },
): Closable {
  return {
    async close() {
      try {
        await app.close();
      } finally {
        await services.shutdown();
      }
    },
  };
}
