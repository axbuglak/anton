import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from "fastify";
import type { ChatApiDeps } from "../api/chat-api-deps.js";
import { registerApprovalRoutes, type ApprovalApiDeps } from "../api/approval-routes.js";
import { registerTaskRoutes, type TaskApiDeps } from "../api/task-routes.js";
import { registerIntegrationRoutes, type IntegrationApiDeps } from "../api/integration-routes.js";
import { registerConversationRoutes } from "../api/conversation-routes.js";
import { registerHealthRoute } from "../api/health-route.js";
import { registerAuditRoutes } from "../api/audit-routes.js";
import type { AuditApiDeps } from "../api/audit-routes.js";
import {
  registerNotificationRoutes,
  type NotificationApiDeps,
} from "../api/notification-routes.js";
import { registerSystemRoutes, type SystemApiDeps } from "../api/system-routes.js";
import { registerPushRoutes, type PushApiDeps } from "../api/push-routes.js";
import { registerMemoryRecordRoutes } from "../api/memory-record-routes.js";
import { registerMemoryRoutes } from "../api/memory-routes.js";
import type { MemoryRecordService } from "@anton/memory";
import type { MemoryService } from "../memory/index.js";
import { registerMessageRoutes } from "../api/message-routes.js";
import { registerRunRoutes } from "../api/run-routes.js";
import { registerAuth, registerLocalhostActor } from "../auth/register-auth.js";
import type { AuthDeps } from "../auth/register-auth.js";
import { isApiPath, registerWebUi } from "./serve-web.js";
import { registerSseShutdown } from "../sse/register-sse-shutdown.js";
import { enforceAccessPolicy, type AccessPolicy } from "./access-policy.js";
import { registerJsonBodyParser } from "./json-body-parser.js";
import { handleClientError } from "./client-error-handler.js";
import { answerFrameworkError, registerErrorHandling } from "./error-handling.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "./request-id.js";

// A 32,000 character message escaped as \uXXXX is about 192 KB of JSON, so 256 KiB fits the
// largest valid send plus its envelope and rejects anything much bigger before it is parsed.
const MAX_BODY_BYTES = 262_144;

// Ids are at most 69 characters (prefix and 64). 128 leaves room, and an id longer than that is
// answered by validation with a clean 400 instead of the router answering 414.
const MAX_PARAM_LENGTH = 128;

// A personal API on loopback: no legitimate request takes 30 s to arrive, so a client that stalls
// mid-request (slowloris) is cut off. SSE is exempt because the stream route sets its own socket
// timeout to 0 after hijacking, and the request timeout only covers receiving the request.
const REQUEST_TIMEOUT_MS = 30_000;
// Idle sockets (a connection that never sends a request) are dropped after two minutes.
const CONNECTION_TIMEOUT_MS = 120_000;
// Short, so idle keep-alive sockets do not pile up.
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
// Bounds how long one connection can be reused before the client reconnects.
const MAX_REQUESTS_PER_SOCKET = 1_000;
// One user, a few tabs: well above real use, and it caps what a flood of connections can hold.
const MAX_CONNECTIONS = 256;

/** The timeouts of the HTTP server. Tests shorten them to prove their behaviour quickly. */
export interface ServerTimeouts {
  readonly requestMs: number;
  readonly connectionMs: number;
  /** How often Node looks for timed-out requests (30 s by default). Only tests set it. */
  readonly checkIntervalMs?: number;
}

const DEFAULT_TIMEOUTS: ServerTimeouts = {
  requestMs: REQUEST_TIMEOUT_MS,
  connectionMs: CONNECTION_TIMEOUT_MS,
};

export interface AppDependencies {
  /** Fastify needs pino's own API. It is the one place the pino type is visible outside logging/. */
  readonly loggerInstance: FastifyBaseLogger;
  readonly version: string;
  readonly now: () => number;
  readonly access: AccessPolicy;
  /** Absent in tests that only need the health route. The composition root passes it last. */
  readonly chatApi?: ChatApiDeps;
  /**
   * Absent without a vault. Passing `memory` (even undefined) registers the memory routes, which
   * then answer `memory_disabled`; tests that do not pass the key have no memory routes at all.
   */
  readonly memory?: { readonly service: MemoryService | undefined };
  /** The memory record routes (P4-07). Absent in tests that do not need them. */
  readonly memoryRecords?: MemoryRecordService;
  /** The approval routes (P5-04). Absent when the server has no tools to approve. */
  readonly approvalApi?: ApprovalApiDeps;
  /** The read-only audit routes (P5-05). */
  readonly auditApi?: AuditApiDeps;
  /** The notification routes (P7-05, ADR-0054). Absent in tests that do not need them. */
  readonly notificationApi?: NotificationApiDeps;
  /** The Web Push device routes (P9-03, ADR-0055). Absent in tests that do not need them. */
  readonly pushApi?: PushApiDeps;
  /** Readiness and the authenticated system status (P10-03, ADR-0064). */
  readonly systemApi?: SystemApiDeps;
  /** The integration routes (P6-04, ADR-0047). Absent in tests that do not need them. */
  readonly integrationApi?: IntegrationApiDeps;
  /** The jobs dashboard routes (P7-09, ADR-0059). Absent in tests that do not need them. */
  readonly taskApi?: TaskApiDeps;
  /** The built web UI directory (P10-01). Absent in development and tests: no UI is served. */
  readonly webRoot?: string;
  /** Only tests pass this, to shorten the defaults. */
  readonly timeouts?: ServerTimeouts;
  /**
   * Client authentication (P5-06, ADR-0042). Absent in tests that need none: every request then
   * acts as the localhost user, exactly as in `localhost-dev`.
   */
  readonly auth?: AuthDeps;
  /** Only tests pass this: told of every route as it is registered, to enumerate them. */
  readonly onRoute?: (route: { readonly method: string; readonly url: string }) => void;
}

/** Builds the HTTP app without listening, so tests can use `app.inject`. */
export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const timeouts = dependencies.timeouts ?? DEFAULT_TIMEOUTS;
  const app = Fastify({
    loggerInstance: dependencies.loggerInstance,
    genReqId: resolveRequestId,
    bodyLimit: MAX_BODY_BYTES,
    requestTimeout: timeouts.requestMs,
    ...(timeouts.checkIntervalMs === undefined
      ? {}
      : { http: { connectionsCheckingInterval: timeouts.checkIntervalMs } }),
    connectionTimeout: timeouts.connectionMs,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    maxRequestsPerSocket: MAX_REQUESTS_PER_SOCKET,
    frameworkErrors: answerFrameworkError,
    clientErrorHandler: handleClientError,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    logController: new LogController({ requestIdLogLabel: "requestId" }),
  });

  app.server.maxConnections = MAX_CONNECTIONS;

  // onSend runs for error responses too, so every response carries the ID.
  app.addHook("onSend", (request, reply, payload, done) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    done(null, payload);
  });

  // API answers carry session-scoped data: never cached by a browser or proxy. SSE hijacks its
  // reply and writes its own headers, so it does not pass here.
  app.addHook("onSend", (request, reply, payload, done) => {
    if (isApiPath(request.url) && reply.getHeader("cache-control") === undefined) {
      void reply.header("cache-control", "no-store");
    }
    done(null, payload);
  });

  const observe = dependencies.onRoute;
  if (observe !== undefined) {
    app.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) observe({ method, url: route.url });
    });
  }

  app.addHook("onRequest", enforceAccessPolicy(dependencies.access));
  // After the Host and Origin policy: a request that fails it never reaches authentication.
  if (dependencies.auth === undefined) {
    registerLocalhostActor(app);
  } else {
    registerAuth(app, dependencies.auth);
  }

  registerJsonBodyParser(app);
  registerErrorHandling(app);
  registerHealthRoute(app, {
    version: dependencies.version,
    startedAtMs: dependencies.now(),
    now: dependencies.now,
  });

  if (dependencies.systemApi !== undefined) registerSystemRoutes(app, dependencies.systemApi);

  if (dependencies.memory !== undefined) {
    registerMemoryRoutes(app, dependencies.memory.service);
  }

  if (dependencies.memoryRecords !== undefined) {
    registerMemoryRecordRoutes(app, dependencies.memoryRecords);
  }

  if (dependencies.auditApi !== undefined) {
    registerAuditRoutes(app, dependencies.auditApi);
  }
  if (dependencies.approvalApi !== undefined) {
    registerApprovalRoutes(app, dependencies.approvalApi);
  }

  if (dependencies.integrationApi !== undefined) {
    registerIntegrationRoutes(app, dependencies.integrationApi);
  }

  if (dependencies.taskApi !== undefined) registerTaskRoutes(app, dependencies.taskApi);

  if (dependencies.notificationApi !== undefined) {
    registerNotificationRoutes(app, dependencies.notificationApi);
    registerSseShutdown(app, dependencies.notificationApi.sse.registry);
  }

  if (dependencies.pushApi !== undefined) registerPushRoutes(app, dependencies.pushApi);

  if (dependencies.chatApi !== undefined) {
    registerConversationRoutes(app, dependencies.chatApi);
    registerMessageRoutes(app, dependencies.chatApi);
    registerRunRoutes(app, dependencies.chatApi);
    registerSseShutdown(app, dependencies.chatApi.sse.registry);
  }

  // Last: the UI answers every GET that no API route took (ADR-0060).
  if (dependencies.webRoot !== undefined) registerWebUi(app, dependencies.webRoot);

  return app;
}
