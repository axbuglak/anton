import type { AuthSession, AuthStore, Clock } from "@anton/domain";
import {
  CLIENT_HEADER_VALUE,
  createSessionRequestSchema,
  pairRequestSchema,
  sessionIdSchema,
} from "@anton/shared";
import type {
  AuthStatus,
  CreatedSession,
  OkResponse,
  PairResponse,
  SessionDto,
  SessionList,
} from "@anton/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AccessPolicy } from "../app/access-policy.js";
import { sendErrorResponse } from "../app/error-handling.js";
import type { AuthMode } from "../config/app-config.js";
import { parseBody, parseParams } from "../api/validation.js";
import { LOCALHOST_ACTOR, actorOf, type Actor } from "./actor.js";
import { SESSION_IDLE_TIMEOUT_MS } from "@anton/database";
import { clearSessionCookie, readSessionCookie, sessionSetCookie } from "./cookies.js";
import {
  createLockoutLimiter,
  createWindowLimiter,
  type LockoutCheck,
  type LockoutLimiter,
} from "./lockout-limiter.js";
import { WEB_UI_ROUTE_PATTERN, isApiPath } from "../app/serve-web.js";
import type { SessionStreams } from "./session-streams.js";
import { generateSessionToken, hashToken } from "./tokens.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
export const SESSION_LIFETIME_MS = 30 * MS_PER_DAY;
export const SETUP_TOKEN_LIFETIME_MS = 15 * MS_PER_MINUTE;

const API = "/api/v1";
const DEFAULT_LABEL = "Web browser";
const UNAUTHORIZED_MESSAGE = "Authentication is required.";
const FORBIDDEN_MESSAGE = "Access is not allowed.";
const TOO_MANY_MESSAGE = "Too many requests.";
const NOT_FOUND_MESSAGE = "Route not found";
const BEARER_PREFIX = "Bearer ";
const BEARER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const MUTATING_METHODS: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"];
const PAIR_KEY = "pair";
const CREDENTIAL_KEY = "credential";
const PAIR_FAILURES = 5;
const CREDENTIAL_FAILURES = 30;
const BASE_LOCK_MS = 30_000;
const MAX_PAIR_LOCK_MS = 60 * MS_PER_MINUTE;
const MAX_CREDENTIAL_LOCK_MS = 15 * MS_PER_MINUTE;
// One user and a few tabs: far above real use, and only a brake on a runaway client.
const MUTATIONS_PER_WINDOW = 300;
const MUTATION_WINDOW_MS = MS_PER_MINUTE;

/**
 * The routes that need no session, by method and route pattern. This is the whole allowlist
 * (ADR-0042): anything else, including an unknown path, is protected in `required` mode.
 */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  `GET ${API}/health`,
  // Container healthchecks often use HEAD. Same data-free route, so it is listed explicitly.
  `HEAD ${API}/health`,
  // Readiness (P10-03, ADR-0064): the container HEALTHCHECK has no cookie. A closed body only.
  `GET ${API}/ready`,
  `HEAD ${API}/ready`,
  `GET ${API}/auth/status`,
  `POST ${API}/auth/pair`,
]);

export interface AuthDeps {
  readonly mode: AuthMode;
  /** Secure, `__Host-` cookie. True for any server bound beyond loopback. */
  readonly secureCookies: boolean;
  readonly store: AuthStore;
  readonly clock: Clock;
  readonly access: AccessPolicy;
  readonly streams: SessionStreams;
  readonly sessionLifetimeMs?: number;
  readonly pairLimiter?: LockoutLimiter;
  readonly credentialLimiter?: LockoutLimiter;
}

type Credential =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly session: AuthSession; readonly via: "cookie" | "bearer" };

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the auth hook for a valid credential, also on a public route. */
    credential: Credential | null;
  }
}

const sessionParamsSchema = z.strictObject({ id: sessionIdSchema });

function toDto(session: AuthSession, currentId: string | null): SessionDto {
  return {
    id: session.id,
    kind: session.kind,
    label: session.label,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    expiresAt: session.expiresAt,
    current: session.id === currentId,
  };
}

function rejectTooMany(
  reply: FastifyReply,
  request: FastifyRequest,
  check: Extract<LockoutCheck, { allowed: false }>,
): FastifyReply {
  void reply.header("retry-after", String(check.retryAfterSeconds));
  return sendErrorResponse(reply, request, 429, "too_many_requests", TOO_MANY_MESSAGE);
}

/**
 * Authentication for the whole app (ADR-0042): one `onRequest` hook (after the Host and Origin
 * policy) that resolves the session and sets `request.actor`, plus the auth routes. Default
 * deny: in `required` mode a route is protected unless it is in `PUBLIC_ROUTES`, and a route
 * nobody remembered to list is protected anyway. In `localhost-dev` the hook only sets the
 * localhost actor and the session routes answer 404.
 */
export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  const { store, streams, clock } = deps;
  const required = deps.mode === "required";
  const lifetimeMs = deps.sessionLifetimeMs ?? SESSION_LIFETIME_MS;
  const pairLimiter =
    deps.pairLimiter ??
    createLockoutLimiter({
      clock,
      maxFailures: PAIR_FAILURES,
      baseLockMs: BASE_LOCK_MS,
      maxLockMs: MAX_PAIR_LOCK_MS,
    });
  const credentialLimiter =
    deps.credentialLimiter ??
    createLockoutLimiter({
      clock,
      maxFailures: CREDENTIAL_FAILURES,
      baseLockMs: BASE_LOCK_MS,
      maxLockMs: MAX_CREDENTIAL_LOCK_MS,
    });
  const mutationWindow = createWindowLimiter({
    clock,
    maxRequests: MUTATIONS_PER_WINDOW,
    windowMs: MUTATION_WINDOW_MS,
  });

  app.decorateRequest("actor", null);
  app.decorateRequest("credential", null);

  // A cookie and an Authorization header together are refused: neither may act as the other.
  function resolveCredential(request: FastifyRequest): Credential {
    const authorization = request.headers.authorization;
    const cookie = readSessionCookie(request.headers.cookie, deps.secureCookies);
    const hasCookieHeader = request.headers.cookie !== undefined;
    if (authorization === undefined && !hasCookieHeader) return { kind: "none" };
    if (authorization !== undefined && hasCookieHeader && cookie !== undefined) {
      return { kind: "invalid" };
    }
    if (authorization !== undefined) {
      const token =
        typeof authorization === "string" && authorization.startsWith(BEARER_PREFIX)
          ? authorization.slice(BEARER_PREFIX.length)
          : undefined;
      if (token === undefined || !BEARER_TOKEN_PATTERN.test(token)) return { kind: "invalid" };
      const session = store.findActiveSession(hashToken(token), "bearer");
      return session === null ? { kind: "invalid" } : { kind: "valid", session, via: "bearer" };
    }
    // Only a cookie header with other cookies (analytics, a dev server) is "none", not a failure.
    if (cookie === undefined) return { kind: "none" };
    const session = store.findActiveSession(hashToken(cookie), "web");
    return session === null ? { kind: "invalid" } : { kind: "valid", session, via: "cookie" };
  }

  function csrfAllowed(request: FastifyRequest): boolean {
    const origin = request.headers.origin;
    return (
      request.headers["x-anton-client"] === CLIENT_HEADER_VALUE &&
      typeof origin === "string" &&
      deps.access.allowedOrigins.has(origin)
    );
  }

  function unauthorized(request: FastifyRequest, reply: FastifyReply): FastifyReply {
    // A stale session cookie is dropped (same name and attributes) so the browser stops sending it.
    if (readSessionCookie(request.headers.cookie, deps.secureCookies) !== undefined) {
      void reply.header("set-cookie", clearSessionCookie(deps.secureCookies));
    }
    return sendErrorResponse(reply, request, 401, "unauthorized", UNAUTHORIZED_MESSAGE);
  }

  app.addHook("onRequest", async (request, reply) => {
    if (!required) {
      request.actor = LOCALHOST_ACTOR;
      return;
    }
    // Session and pairing answers are never cached by a browser or a proxy.
    if (request.url.startsWith(`${API}/auth/`)) void reply.header("cache-control", "no-store");
    const credential = resolveCredential(request);
    request.credential = credential;
    const routePattern = request.routeOptions.url;
    // The built UI (static, secret-free) must load before pairing. Its catch-all route is public
    // for non-API paths only: an unknown /api path is still protected, with no route oracle.
    const isWebUi =
      routePattern === WEB_UI_ROUTE_PATTERN &&
      (request.method === "GET" || request.method === "HEAD") &&
      !isApiPath(request.url);
    const isPublic =
      isWebUi ||
      (routePattern !== undefined && PUBLIC_ROUTES.has(`${request.method} ${routePattern}`));
    if (isPublic) return;

    if (credential.kind !== "valid") {
      // A valid token is never blocked by the failure lockout, so a flood of bad guesses cannot
      // lock the owner out. A bad one is counted, and answered 429 while locked.
      // Only guesses sent as an Authorization header count: a stale cookie belongs to a
      // legitimate browser and always gets the plain 401 (it cannot be guessed usefully anyway,
      // 256 bits). 429 therefore never hides the 401 a stale client needs to re-pair.
      if (credential.kind === "invalid" && request.headers.authorization !== undefined) {
        const locked = credentialLimiter.check(CREDENTIAL_KEY);
        if (!locked.allowed && request.headers.cookie === undefined) {
          return rejectTooMany(reply, request, locked);
        }
        credentialLimiter.recordFailure(CREDENTIAL_KEY);
      }
      return unauthorized(request, reply);
    }

    const { session, via } = credential;
    if (via === "cookie" && MUTATING_METHODS.includes(request.method) && !csrfAllowed(request)) {
      return sendErrorResponse(reply, request, 403, "forbidden", FORBIDDEN_MESSAGE);
    }
    if (MUTATING_METHODS.includes(request.method)) {
      const window = mutationWindow();
      if (!window.allowed) return rejectTooMany(reply, request, window);
    }
    store.touch(session.id);
    const endsAtMs = Math.min(
      Date.parse(session.expiresAt),
      Date.parse(session.lastSeenAt) + SESSION_IDLE_TIMEOUT_MS,
    );
    streams.register(session.id, reply.raw, endsAtMs);
    request.actor = { actor: "user", sessionId: session.id, via } satisfies Actor;
  });

  function currentSessionId(request: FastifyRequest): string | null {
    return actorOf(request).sessionId;
  }

  function notFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
    return sendErrorResponse(reply, request, 404, "not_found", NOT_FOUND_MESSAGE);
  }

  app.get(`${API}/auth/status`, { exposeHeadRoute: false }, async (request, reply) => {
    if (
      required &&
      request.credential?.kind === "invalid" &&
      readSessionCookie(request.headers.cookie, deps.secureCookies) !== undefined
    ) {
      void reply.header("set-cookie", clearSessionCookie(deps.secureCookies));
    }
    const body: AuthStatus = required
      ? {
          mode: "required",
          paired: store.hasOwner(),
          authenticated: request.credential?.kind === "valid",
        }
      : { mode: "localhost-dev", paired: false, authenticated: true };
    return reply.send(body);
  });

  app.post(`${API}/auth/pair`, async (request, reply) => {
    // Closed while any session is active, and absent in `localhost-dev`.
    if (!required || store.hasActiveWebSession()) return notFound(request, reply);
    const body = parseBody(pairRequestSchema, request.body);
    const token = generateSessionToken();
    const outcome = store.pair({
      presentedHash: hashToken(body.token),
      session: {
        tokenHash: hashToken(token),
        kind: "web",
        label: body.label ?? DEFAULT_LABEL,
        expiresAt: new Date(clock.now().getTime() + lifetimeMs).toISOString(),
      },
    });
    if (outcome.outcome === "refused") {
      // The token was verified first. The lock slows WRONG guesses only: the correct token is
      // always accepted, so nobody can keep the owner out by flooding (ADR-0042).
      const locked = pairLimiter.check(PAIR_KEY);
      if (!locked.allowed) return rejectTooMany(reply, request, locked);
      pairLimiter.recordFailure(PAIR_KEY);
      return sendErrorResponse(reply, request, 401, "unauthorized", UNAUTHORIZED_MESSAGE);
    }
    pairLimiter.recordSuccess(PAIR_KEY);
    void reply.header("set-cookie", sessionSetCookie(token, deps.secureCookies, lifetimeMs));
    const response: PairResponse = { session: toDto(outcome.session, outcome.session.id) };
    return reply.send(response);
  });

  app.get(`${API}/auth/sessions`, { exposeHeadRoute: false }, async (request, reply) => {
    if (!required) return notFound(request, reply);
    const current = currentSessionId(request);
    const response: SessionList = {
      items: store.listActive().map((session) => toDto(session, current)),
    };
    return reply.send(response);
  });

  app.post(`${API}/auth/sessions`, async (request, reply) => {
    if (!required) return notFound(request, reply);
    // Only a web session mints bearer sessions: a leaked bearer token cannot make more.
    if (actorOf(request).via !== "cookie") {
      return sendErrorResponse(reply, request, 403, "forbidden", FORBIDDEN_MESSAGE);
    }
    const body = parseBody(createSessionRequestSchema, request.body);
    const token = generateSessionToken();
    const session = store.createSession({
      tokenHash: hashToken(token),
      kind: body.kind,
      label: body.label,
      expiresAt: new Date(clock.now().getTime() + lifetimeMs).toISOString(),
    });
    const response: CreatedSession = {
      session: toDto(session, currentSessionId(request)),
      token,
    };
    return reply.status(201).send(response);
  });

  function revoke(request: FastifyRequest, reply: FastifyReply, sessionId: string): boolean {
    const revoked = store.revoke(sessionId);
    if (revoked === null) return false;
    streams.closeSession(revoked.id, reply.raw);
    if (revoked.id === currentSessionId(request)) {
      void reply.header("set-cookie", clearSessionCookie(deps.secureCookies));
    }
    return true;
  }

  app.delete(`${API}/auth/sessions/:id`, async (request, reply) => {
    if (!required) return notFound(request, reply);
    const { id } = parseParams(sessionParamsSchema, request.params);
    // A bearer session can end only itself; a web session ends any.
    if (actorOf(request).via !== "cookie" && id !== currentSessionId(request)) {
      return sendErrorResponse(reply, request, 403, "forbidden", FORBIDDEN_MESSAGE);
    }
    if (!revoke(request, reply, id)) return notFound(request, reply);
    const response: OkResponse = { ok: true };
    return reply.send(response);
  });

  app.post(`${API}/auth/logout`, async (request, reply) => {
    if (!required) return notFound(request, reply);
    const id = currentSessionId(request);
    if (id !== null) revoke(request, reply, id);
    const response: OkResponse = { ok: true };
    return reply.send(response);
  });
}

/** Without auth wiring (tests that need none): every request acts as the localhost user. */
export function registerLocalhostActor(app: FastifyInstance): void {
  app.decorateRequest("actor", null);
  app.decorateRequest("credential", null);
  app.addHook("onRequest", (request) => {
    request.actor = LOCALHOST_ACTOR;
    return Promise.resolve();
  });
}
