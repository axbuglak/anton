import { pino, type Logger as PinoLogger } from "pino";
import type { LogLevel } from "../config/app-config.js";
import type { Logger, LogSink } from "./logger.js";
import { sanitizeJsonLine } from "./sanitize-log-fields.js";

export interface LoggerOptions {
  readonly level: LogLevel;
  /** Exact secret values (such as the gateway key) to mask if they show up inside any string. */
  readonly secretValues?: readonly string[];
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

/**
 * The raw pino instance, for the one consumer that needs pino's own API (Fastify's logger).
 * Everything else uses `createLogger`. Redaction is configured here, so it cannot drift.
 */
export function createPinoLogger(options: LoggerOptions, sink?: LogSink): PinoLogger {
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
  };
  return sink ? pino(pinoOptions, sink) : pino(pinoOptions);
}

/** Writes JSON lines to stdout unless a sink is given. Timestamps are UTC ISO strings. */
export function createLogger(options: LoggerOptions, sink?: LogSink): Logger {
  return adaptPino(createPinoLogger(options, sink));
}
