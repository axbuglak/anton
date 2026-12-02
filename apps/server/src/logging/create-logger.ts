import { pino, type Logger as PinoLogger } from "pino";
import type { LogLevel } from "../config/app-config.js";
import type { Logger, LogSink } from "./logger.js";
import { sanitizeJsonLine } from "./sanitize-log-fields.js";

export interface LoggerOptions {
  readonly level: LogLevel;
  /** Exact secret values (such as the gateway key) to mask if they show up inside any string. */
  readonly secretValues?: readonly string[];
}

const MAX_LOGGED_PATH_LENGTH = 200;

/** What the request serializer reads. Fastify's request satisfies it, and so does a raw one. */
interface LoggableRequest {
  readonly method?: string;
  readonly url?: string;
}

/**
 * Fastify's default request serializer logs the full URL (query strings can hold cursors), the
 * Host header and the client address. Only the method and the path are needed to follow a request.
 */
function serializeRequest(request: LoggableRequest): { method?: string; path?: string } {
  const path = request.url?.split("?", 1)[0]?.slice(0, MAX_LOGGED_PATH_LENGTH);
  return {
    ...(request.method === undefined ? {} : { method: request.method }),
    ...(path === undefined ? {} : { path }),
  };
}

/** Adapter: keeps pino's API out of the rest of the server. */
function adaptPino(instance: PinoLogger): Logger {
  return {
    debug: (fields, message) => {
      instance.debug(fields, message);
    },
    info: (fields, message) => {
      instance.info(fields, message);
    },
    warn: (fields, message) => {
      instance.warn(fields, message);
    },
    error: (fields, message) => {
      instance.error(fields, message);
    },
    child: (bindings) => adaptPino(instance.child(bindings)),
  };
}

function buildPino(
  options: LoggerOptions,
  sink: LogSink | undefined,
  extra: pino.LoggerOptions,
): PinoLogger {
  const sanitizeOptions = { secretValues: options.secretValues ?? [] };
  const pinoOptions = {
    level: options.level,
    // null drops the default pid and hostname fields.
    base: null,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    // Runs on the final JSON line, after pino has serialized request, response and error objects.
    // A formatter would see Fastify's raw request and reply instead, with sockets and bodies.
    hooks: { streamWrite: (line: string) => sanitizeJsonLine(line, sanitizeOptions) },
    ...extra,
  };
  return sink ? pino(pinoOptions, sink) : pino(pinoOptions);
}

/**
 * The raw pino instance, for the one consumer that needs pino's own API (Fastify's logger).
 * Everything else uses `createLogger`. Redaction is configured here, so it cannot drift.
 * Request lines carry the method and path only (see `serializeRequest`).
 */
export function createPinoLogger(options: LoggerOptions, sink?: LogSink): PinoLogger {
  return buildPino(options, sink, { serializers: { req: serializeRequest } });
}

/** Writes JSON lines to stdout unless a sink is given. Timestamps are UTC ISO strings. */
export function createLogger(options: LoggerOptions, sink?: LogSink): Logger {
  return adaptPino(buildPino(options, sink, {}));
}
