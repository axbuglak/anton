import {
  memoryReindexQuerySchema,
  memorySearchQuerySchema,
  memoryStatusQuerySchema,
} from "@anton/shared";
import type {
  MemoryReindexResponse,
  MemorySearchResponse,
  MemoryStatusResponse,
} from "@anton/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendErrorResponse } from "../app/error-handling.js";
import type { MemoryService, MemoryStatus } from "../memory/index.js";
import { parseQuery } from "./validation.js";

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MEMORY_DISABLED_MESSAGE = "Notes search is not configured.";
const HTTP_CONFLICT = 409;
const INTEGRATION_OFF_MESSAGE = "The Obsidian integration is switched off.";

function toStatusDto(status: MemoryStatus): MemoryStatusResponse {
  const { lastRun } = status;
  return {
    watcher: status.watcher,
    notes: { indexed: status.stats.indexedNotes, failed: status.stats.failedNotes },
    chunks: status.stats.chunks,
    lastRun:
      lastRun === null
        ? null
        : "summary" in lastRun.result
          ? {
              finishedAt: lastRun.finishedAt,
              trigger: lastRun.trigger,
              outcome: "completed",
              ...lastRun.result.summary,
            }
          : {
              finishedAt: lastRun.finishedAt,
              trigger: lastRun.trigger,
              outcome: "failed",
              errorCode: lastRun.result.errorCode,
            },
    recentErrors: status.recentErrors.map((entry) => ({ code: entry.code, at: entry.at })),
  };
}

function integrationOff(reply: FastifyReply, request: FastifyRequest): FastifyReply {
  return sendErrorResponse(
    reply,
    request,
    HTTP_CONFLICT,
    "integration_disabled",
    INTEGRATION_OFF_MESSAGE,
  );
}

/**
 * Owns GET /api/v1/memory/status, POST /api/v1/memory/reindex and GET /api/v1/memory/search. Without a vault the service is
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
    if (!memory.isActive()) return integrationOff(reply, request);
    const result = await memory.reindex({ force: query.force === "true" });
    const body: MemoryReindexResponse =
      result.outcome === "already_running"
        ? { outcome: "already_running" }
        : { outcome: "completed", ...result.summary };
    return reply.status(HTTP_OK).send(body);
  });

  app.get("/api/v1/memory/status", { exposeHeadRoute: false }, async (request, reply) => {
    parseQuery(memoryStatusQuerySchema, request.query);
    if (memory === undefined) {
      return sendErrorResponse(
        reply,
        request,
        HTTP_SERVICE_UNAVAILABLE,
        "memory_disabled",
        MEMORY_DISABLED_MESSAGE,
      );
    }
    if (!memory.isActive()) return integrationOff(reply, request);
    return reply.status(HTTP_OK).send(toStatusDto(memory.status()));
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
    if (!memory.isActive()) return integrationOff(reply, request);
    const body: MemorySearchResponse = { hits: [...memory.search(query.q, query.limit)] };
    return reply.status(HTTP_OK).send(body);
  });
}
