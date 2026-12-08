import { conversationIdSchema, runIdSchema } from "@anton/shared";
import { InvalidArgumentError } from "./http/invalid-argument-error.js";

const API_PREFIX = "/api/v1";

interface IdSchema {
  safeParse(value: unknown): { readonly success: boolean };
}

export interface ListQueryParams {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

// Ids are validated here, before any request, so a value such as "../x" can never reach a URL.
function pathSegment(schema: IdSchema, argument: string, value: string): string {
  if (typeof value !== "string" || !schema.safeParse(value).success) {
    throw new InvalidArgumentError(argument);
  }
  return encodeURIComponent(value);
}

function withQuery(path: string, { limit, cursor }: ListQueryParams): string {
  const query = new URLSearchParams();
  if (limit !== undefined) {
    query.set("limit", String(limit));
  }
  if (cursor !== undefined) {
    query.set("cursor", cursor);
  }
  const serialized = query.toString();
  return serialized === "" ? path : `${path}?${serialized}`;
}

export function healthPath(): string {
  return `${API_PREFIX}/health`;
}

export function conversationsPath(query: ListQueryParams = {}): string {
  return withQuery(`${API_PREFIX}/conversations`, query);
}

export function conversationPath(conversationId: string): string {
  return `${API_PREFIX}/conversations/${pathSegment(conversationIdSchema, "conversationId", conversationId)}`;
}

export function messagesPath(conversationId: string, query: ListQueryParams = {}): string {
  return withQuery(`${conversationPath(conversationId)}/messages`, query);
}

export function memoryReindexPath(): string {
  return `${API_PREFIX}/memory/reindex`;
}

export function memoryStatusPath(): string {
  return `${API_PREFIX}/memory/status`;
}

export function memorySearchPath(query: string, limit?: number): string {
  const params = new URLSearchParams({ q: query });
  if (limit !== undefined) {
    params.set("limit", String(limit));
  }
  return `${API_PREFIX}/memory/search?${params.toString()}`;
}

export function runCancelPath(runId: string): string {
  return `${API_PREFIX}/runs/${pathSegment(runIdSchema, "runId", runId)}/cancel`;
}

export function runEventsPath(runId: string): string {
  return `${API_PREFIX}/runs/${pathSegment(runIdSchema, "runId", runId)}/events`;
}
