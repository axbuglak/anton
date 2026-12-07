import { conversationIdSchema, listQuerySchema, sendMessageRequestSchema } from "@anton/shared";
import type { MessageDto, Page, SendMessageResponse } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sendErrorResponse } from "../app/error-handling.js";
import type { ChatApiDeps } from "./chat-api-deps.js";
import { toMessageDto } from "./dto-mappers.js";
import { parseBody, parseParams, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MESSAGES_PATH = "/api/v1/conversations/:id/messages";
const MODEL_UNAVAILABLE_MESSAGE = "No model provider is configured.";

const conversationParamsSchema = z.strictObject({ id: conversationIdSchema });

/**
 * Owns GET and POST /api/v1/conversations/:id/messages.
 * Fastify 5 adds a HEAD route for every GET, so these routes set `exposeHeadRoute: false`.
 */
export function registerMessageRoutes(app: FastifyInstance, deps: ChatApiDeps): void {
  app.get(MESSAGES_PATH, { exposeHeadRoute: false }, async (request, reply) => {
    const { id } = parseParams(conversationParamsSchema, request.params);
    const query = parseQuery(listQuerySchema, request.query);
    const page = deps.repositories.messages.list(id, {
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
    const preview = {
      redact: deps.redactor,
      findExecution: (executionId: string) => deps.repositories.toolExecutions.get(executionId),
    };
    const body: Page<MessageDto> = {
      items: page.items.map((stored) => toMessageDto(stored, preview)),
      nextCursor: page.nextCursor,
    };
    return reply.status(HTTP_OK).send(body);
  });

  app.post(MESSAGES_PATH, async (request, reply) => {
    const { id } = parseParams(conversationParamsSchema, request.params);
    const { text } = parseBody(sendMessageRequestSchema, request.body);
    if (deps.chat === undefined) {
      return sendErrorResponse(
        reply,
        request,
        HTTP_SERVICE_UNAVAILABLE,
        "model_unavailable",
        MODEL_UNAVAILABLE_MESSAGE,
      );
    }
    const { runId } = deps.chat.sendMessage({ conversationId: id, text });
    const body: SendMessageResponse = { runId };
    return reply.status(HTTP_ACCEPTED).send(body);
  });
}
