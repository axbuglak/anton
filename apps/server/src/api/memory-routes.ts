import { memoryReindexQuerySchema, memorySearchQuerySchema } from "@anton/shared";
import type { MemoryReindexResponse, MemorySearchResponse } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import type { MemoryService } from "../memory/index.js";
import { parseQuery } from "./validation.js";

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MEMORY_DISABLED_MESSAGE = "Notes search is not configured.";

/**
 * Owns POST /api/v1/memory/reindex and GET /api/v1/memory/search. Without a vault the service is
 * undefined and both answer 503 `memory_disabled`. Responses hold counts, or snippets of notes the
 * caller asked about: never a vault path (note paths are vault-relative).
 */
export function registerMemoryRoutes(
  app: FastifyInstance,
  memory: MemoryService | undefined,
): void {
  app.post("/api/v1/memory/reindex", async (request, reply) => {
    if (memory === undefined) {
      return sendErrorResponse(
        reply,
        request,
        HTTP_SERVICE_UNAVAILABLE,
        "memory_disabled",
        MEMORY_DISABLED_MESSAGE,
      );
    }
    const query = parseQuery(memoryReindexQuerySchema, request.query);
    const result = await memory.reindex({ force: query.force === "true" });
    const body: MemoryReindexResponse =
      result.outcome === "already_running"
        ? { outcome: "already_running" }
        : { outcome: "completed", ...result.summary };
    return reply.status(HTTP_OK).send(body);
  });

  app.get("/api/v1/memory/search", { exposeHeadRoute: false }, async (request, reply) => {
    const query = parseQuery(memorySearchQuerySchema, request.query);
    if (memory === undefined) {
      return sendErrorResponse(
        reply,
        request,
        HTTP_SERVICE_UNAVAILABLE,
        "memory_disabled",
        MEMORY_DISABLED_MESSAGE,
      );
    }
    const body: MemorySearchResponse = { hits: [...memory.search(query.q, query.limit)] };
    return reply.status(HTTP_OK).send(body);
  });
}
