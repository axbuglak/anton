import type { FastifyInstance } from "fastify";

const MILLISECONDS_PER_SECOND = 1_000;

export interface HealthRouteOptions {
  readonly version: string;
  readonly startedAtMs: number;
  readonly now: () => number;
}

export interface HealthResponse {
  readonly status: "ok";
  readonly version: string;
  readonly uptimeSeconds: number;
}

// The injected clock is wall time, which can step backwards (NTP). The response schema
// rejects a negative uptime, so a step must not turn a healthy server into a failing client.
function uptimeSeconds(options: HealthRouteOptions): number {
  const elapsedMs = Math.max(0, options.now() - options.startedAtMs);
  return Math.floor(elapsedMs / MILLISECONDS_PER_SECOND);
}

/** Liveness only. It reports nothing about config, dependencies or the host. */
export function registerHealthRoute(app: FastifyInstance, options: HealthRouteOptions): void {
  app.get("/api/v1/health", (_request, reply) => {
    const response: HealthResponse = {
      status: "ok",
      version: options.version,
      uptimeSeconds: uptimeSeconds(options),
    };
    return reply.send(response);
  });
}
