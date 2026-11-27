import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { registerHealthRoute } from "../api/health-route.js";
import { registerErrorHandling } from "./error-handling.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "./request-id.js";

export interface AppDependencies {
  /** Fastify needs pino's own API. It is the one place the pino type is visible outside logging/. */
  readonly loggerInstance: FastifyBaseLogger;
  readonly version: string;
  readonly now: () => number;
}

/** Builds the HTTP app without listening, so tests can use `app.inject`. */
export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({
    loggerInstance: dependencies.loggerInstance,
    genReqId: resolveRequestId,
    logController: new LogController({ requestIdLogLabel: "requestId" }),
  });

  // onSend runs for error responses too, so every response carries the ID.
  app.addHook("onSend", (request, reply, payload, done) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    done(null, payload);
  });

  registerErrorHandling(app);
  registerHealthRoute(app, {
    version: dependencies.version,
    startedAtMs: dependencies.now(),
    now: dependencies.now,
  });

  return app;
}
