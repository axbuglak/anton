import type { ApprovalActor } from "@anton/domain";
import type { FastifyRequest } from "fastify";

/**
 * Who a request is acting as. Set by the auth hook from the session, never from anything the
 * client sends in a body, so handlers record it without parsing a token (ADR-0042). One user
 * today, so `actor` is the closed-list value `user`; `sessionId` says which session it was.
 */
export interface Actor {
  readonly actor: ApprovalActor;
  /** Null in `localhost-dev`, where there is no session. */
  readonly sessionId: string | null;
  readonly via: "localhost" | "cookie" | "bearer";
}

export const LOCALHOST_ACTOR: Actor = { actor: "user", sessionId: null, via: "localhost" };

declare module "fastify" {
  interface FastifyRequest {
    actor: Actor | null;
  }
}

/** The hook sets it before any handler runs. A missing actor is a wiring bug: fail closed. */
export function actorOf(request: FastifyRequest): Actor {
  if (request.actor === null) {
    throw new Error("The auth hook did not run for this request");
  }
  return request.actor;
}
