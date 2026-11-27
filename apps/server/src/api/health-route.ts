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

/** Liveness only. It reports nothing about config, dependencies or the host. */
export function registerHealthRoute(app: FastifyInstance, options: HealthRouteOptions): void {
  app.get("/api/v1/health", (_request, reply) => {
    const response: HealthResponse = {
      status: "ok",
      version: options.version,
      uptimeSeconds: Math.floor((options.now() - options.startedAtMs) / MILLISECONDS_PER_SECOND),
    };
    return reply.send(response);
  });
}
