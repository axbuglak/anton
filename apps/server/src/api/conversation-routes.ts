import { RepositoryError } from "@anton/domain";
import type { Conversation } from "@anton/domain";
import {
  conversationIdSchema,
  createConversationRequestSchema,
  listQuerySchema,
  updateConversationRequestSchema,
} from "@anton/shared";
import type { ConversationDto, Page } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { updateConversation } from "../application/update-conversation.js";
import type { ChatApiDeps } from "./chat-api-deps.js";
import { toConversationDto } from "./dto-mappers.js";
import { parseBody, parseParams, parseQuery } from "./validation.js";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const CONVERSATIONS_PATH = "/api/v1/conversations";
const CONVERSATION_PATH = `${CONVERSATIONS_PATH}/:id`;

const conversationParamsSchema = z.strictObject({ id: conversationIdSchema });

// A GET route gets a HEAD twin in Fastify 5, which would skip the JSON 404 for unknown routes.
const GET_ONLY = { exposeHeadRoute: false } as const;

/**
 * Owns GET and POST /api/v1/conversations, and GET and PATCH /api/v1/conversations/:id.
 * Fastify 5 adds a HEAD route for every GET, so these routes set `exposeHeadRoute: false`.
 */
export function registerConversationRoutes(app: FastifyInstance, deps: ChatApiDeps): void {
  const { repositories } = deps;

  function toDto(conversation: Conversation): ConversationDto {
    return toConversationDto(conversation, deps.chat?.activeRunId(conversation.id) ?? null);
  }

  app.get(CONVERSATIONS_PATH, GET_ONLY, async (request, reply) => {
    const query = parseQuery(listQuerySchema, request.query);
    const page = repositories.conversations.list({
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
    const body: Page<ConversationDto> = {
      items: page.items.map(toDto),
      nextCursor: page.nextCursor,
    };
    return reply.status(HTTP_OK).send(body);
  });

  app.post(CONVERSATIONS_PATH, async (request, reply) => {
    // A client may send no body at all (curl), but an explicit `null` is not an empty object.
    const input = parseBody(
      createConversationRequestSchema,
      request.body === undefined ? {} : request.body,
    );
    const conversation = repositories.conversations.create(
      input.title === undefined ? {} : { title: input.title },
    );
    return reply
      .status(HTTP_CREATED)
      .header("location", `${CONVERSATIONS_PATH}/${conversation.id}`)
      .send(toDto(conversation));
  });

  app.get(CONVERSATION_PATH, GET_ONLY, async (request, reply) => {
    const { id } = parseParams(conversationParamsSchema, request.params);
    const conversation = repositories.conversations.get(id);
    if (conversation === null) {
      throw new RepositoryError("conversation_not_found", id);
    }
    return reply.status(HTTP_OK).send(toDto(conversation));
  });

  app.patch(CONVERSATION_PATH, async (request, reply) => {
    const { id } = parseParams(conversationParamsSchema, request.params);
    const patch = parseBody(updateConversationRequestSchema, request.body);
    const conversation = updateConversation(repositories.conversations, id, {
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
      ...(patch.retrievalEnabled === undefined ? {} : { retrievalEnabled: patch.retrievalEnabled }),
    });
    return reply.status(HTTP_OK).send(toDto(conversation));
  });
}
