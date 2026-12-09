import { RepositoryError } from "@anton/domain";
import { runIdSchema } from "@anton/shared";
import type { CancelRunResponse, RunDto } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { streamRunEvents } from "../sse/stream-run-events.js";
import type { ChatApiDeps } from "./chat-api-deps.js";
import { toRunDto } from "./dto-mappers.js";
import { parseParams } from "./validation.js";

const HTTP_OK = 200;
const NOT_ACTIVE: CancelRunResponse = { outcome: "not_active" };

const runParamsSchema = z.strictObject({ id: runIdSchema });

/**
 * Owns GET /api/v1/runs/:id, GET /api/v1/runs/:id/events (SSE) and POST /api/v1/runs/:id/cancel.
 * Fastify 5 adds a HEAD route for every GET, so the GET routes set `exposeHeadRoute: false`.
 */
export function registerRunRoutes(app: FastifyInstance, deps: ChatApiDeps): void {
  // Reads the stored run, so it needs no model provider and also answers for runs of a past process.
  app.get("/api/v1/runs/:id", { exposeHeadRoute: false }, async (request, reply) => {
    const { id } = parseParams(runParamsSchema, request.params);
    const run = deps.repositories.runs.get(id);
    if (run === null) {
      throw new RepositoryError("run_not_found", id);
    }
    const body: RunDto = toRunDto(run, deps.repositories.runs.listSources(id));
    return reply.status(HTTP_OK).send(body);
  });

  app.get("/api/v1/runs/:id/events", { exposeHeadRoute: false }, async (request, reply) => {
    const { id } = parseParams(runParamsSchema, request.params);
    // No async work before the helper: it takes a connection slot and hijacks the socket.
    await streamRunEvents(
      request,
      reply,
      { bus: deps.bus, registry: deps.sse.registry, scheduleInterval: deps.sse.scheduleInterval },
      { runId: id },
    );
    return reply;
  });

  // Unknown, finished and foreign runs all answer `not_active`, so ids reveal nothing.
  app.post("/api/v1/runs/:id/cancel", async (request, reply) => {
    const { id } = parseParams(runParamsSchema, request.params);
    const result: CancelRunResponse = deps.chat?.cancelRun(id) ?? NOT_ACTIVE;
    return reply.status(HTTP_OK).send(result);
  });
}
