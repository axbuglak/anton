import type { MemoryRecord } from "@anton/domain";
import type { MemoryRecordService } from "@anton/memory";
import {
  memoryRecordEditRequestSchema,
  memoryRecordListQuerySchema,
  memoryRecordParamsSchema,
} from "@anton/shared";
import type { DeleteMemoryRecordResponse, MemoryRecordDto, MemoryRecordPage } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { parseBody, parseParams, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const MEMORIES_PATH = "/api/v1/memories";
const MEMORY_PATH = `${MEMORIES_PATH}/:id`;
const GET_ONLY = { exposeHeadRoute: false } as const;

/** Explicit field-by-field copy: a new domain field never reaches a client by accident. */
export function toMemoryRecordDto(record: MemoryRecord): MemoryRecordDto {
  return {
    id: record.id,
    content: record.content,
    category: record.category,
    origin: record.origin,
    confidence: record.confidence,
    reviewStatus: record.reviewStatus,
    source: {
      type: record.source.type,
      ref: record.source.ref,
      conversationId: record.source.conversationId,
    },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Owns GET /api/v1/memories (list, `?status=pending_review` is the review queue), GET, PATCH and
 * DELETE /api/v1/memories/:id, and POST /api/v1/memories/:id/confirm and /reject (ADR-0034).
 * These are the only ways a memory's review status or text changes after creation: the user, over
 * the loopback and Origin policy. Responses hold the record fields and nothing else, and errors
 * are fixed text that never echoes content. A rejected memory is hidden from the default list.
 */
export function registerMemoryRecordRoutes(
  app: FastifyInstance,
  memory: MemoryRecordService,
): void {
  app.get(MEMORIES_PATH, GET_ONLY, async (request, reply) => {
    const query = parseQuery(memoryRecordListQuerySchema, request.query);
    const page = memory.list(
      {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.category === undefined ? {} : { category: query.category }),
      },
      {
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      },
    );
    const body: MemoryRecordPage = {
      items: page.items.map(toMemoryRecordDto),
      nextCursor: page.nextCursor,
    };
    return reply.status(HTTP_OK).send(body);
  });

  app.get(MEMORY_PATH, GET_ONLY, async (request, reply) => {
    const { id } = parseParams(memoryRecordParamsSchema, request.params);
    return reply.status(HTTP_OK).send(toMemoryRecordDto(memory.get(id)));
  });

  app.patch(MEMORY_PATH, async (request, reply) => {
    const { id } = parseParams(memoryRecordParamsSchema, request.params);
    const patch = parseBody(memoryRecordEditRequestSchema, request.body);
    const updated = memory.edit(id, {
      ...(patch.content === undefined ? {} : { content: patch.content }),
      ...(patch.category === undefined ? {} : { category: patch.category }),
    });
    return reply.status(HTTP_OK).send(toMemoryRecordDto(updated));
  });

  app.post(`${MEMORY_PATH}/confirm`, async (request, reply) => {
    const { id } = parseParams(memoryRecordParamsSchema, request.params);
    return reply.status(HTTP_OK).send(toMemoryRecordDto(memory.confirm(id)));
  });

  app.post(`${MEMORY_PATH}/reject`, async (request, reply) => {
    const { id } = parseParams(memoryRecordParamsSchema, request.params);
    return reply.status(HTTP_OK).send(toMemoryRecordDto(memory.reject(id)));
  });

  app.delete(MEMORY_PATH, async (request, reply) => {
    const { id } = parseParams(memoryRecordParamsSchema, request.params);
    memory.delete(id);
    const body: DeleteMemoryRecordResponse = { outcome: "deleted" };
    return reply.status(HTTP_OK).send(body);
  });
}
