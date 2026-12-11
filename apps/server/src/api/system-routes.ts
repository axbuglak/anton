import { publicReadinessSchema, systemStatusSchema } from "@anton/shared";
import type { Readiness, SystemStatus } from "@anton/shared";
import type { FastifyInstance } from "fastify";

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
const HTTP_INTERNAL_ERROR = 500;
const STATUS_INVALID_CODE = "system_status_invalid";
const GET_ONLY = { exposeHeadRoute: false } as const;

export interface SystemApiDeps {
  readonly readiness: () => Readiness;
  readonly status: () => SystemStatus;
  /** Told a closed code when the status diverges from its schema. */
  readonly onError?: (code: string) => void;
}

/**
 * `GET /api/v1/ready` is PUBLIC (ADR-0064): the container HEALTHCHECK has no cookie. The body is
 * the closed readiness shape and nothing else. `GET /api/v1/system/status` is authenticated like
 * every other route (default deny, ADR-0042). Both are read-only.
 */
export function registerSystemRoutes(app: FastifyInstance, deps: SystemApiDeps): void {
  // HEAD is public too: Docker and load balancers probe with it. Same closed body, no status detail.
  app.get("/api/v1/ready", (_request, reply) => {
    const readiness = deps.readiness();
    return reply
      .status(readiness.status === "ready" ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE)
      .send(publicReadinessSchema.parse({ status: readiness.status }));
  });

  app.get("/api/v1/system/status", GET_ONLY, (_request, reply) => {
    // Fail closed: a body that no longer matches the strict schema is never sent.
    const parsed = systemStatusSchema.safeParse(deps.status());
    if (!parsed.success) {
      deps.onError?.(STATUS_INVALID_CODE);
      return reply.status(HTTP_INTERNAL_ERROR).send({ error: { code: "internal_error" } });
    }
    return reply.status(HTTP_OK).send(parsed.data);
  });
}
