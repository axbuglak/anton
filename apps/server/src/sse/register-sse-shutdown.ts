import type { FastifyInstance } from "fastify";
import type { SseConnectionRegistry } from "./sse-connection-registry.js";

/**
 * `app.close()` waits for open connections, and an SSE stream never ends on its own.
 * `preClose` runs before that wait, so the streams are ended first.
 */
export function registerSseShutdown(app: FastifyInstance, registry: SseConnectionRegistry): void {
  app.addHook("preClose", (done) => {
    registry.closeAll();
    done();
  });
}
