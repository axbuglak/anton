import type { Clock, JsonObject } from "@anton/domain";

/** Structured fields only, so a tool cannot log a free-form string by accident. */
export interface ToolLogger {
  debug(fields: JsonObject, message: string): void;
  info(fields: JsonObject, message: string): void;
  warn(fields: JsonObject, message: string): void;
  error(fields: JsonObject, message: string): void;
}

/**
 * Everything a tool may touch. No database, no secrets, no config: anything else a tool needs
 * is an injected service captured when the tool is built.
 */
export interface ToolContext {
  readonly runId: string;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly logger: ToolLogger;
  readonly clock: Clock;
}

const LOGGER_METHODS = ["debug", "info", "warn", "error"] as const;

/**
 * Facade over the caller's logger: only the four declared methods, bound once to the original,
 * in a frozen object. A pino instance also carries `level`, `child`, `bindings` and transport
 * settings, and a tool must see none of that nor be able to overwrite a method.
 */
function createLoggerFacade(logger: ToolLogger): ToolLogger {
  const [debug, info, warn, error] = LOGGER_METHODS.map((method) => logger[method].bind(logger));
  return Object.freeze({
    debug: debug as ToolLogger["debug"],
    info: info as ToolLogger["info"],
    warn: warn as ToolLogger["warn"],
    error: error as ToolLogger["error"],
  });
}

/** Facade over the caller's clock: only `now`, bound to the original. */
function createClockFacade(clock: Clock): Clock {
  return Object.freeze({ now: clock.now.bind(clock) });
}

/**
 * Copies exactly the five contract fields, so extra properties never reach a tool. The signal is
 * kept by identity so an abort reaches the tool. Logger and clock are frozen facades.
 */
export function createToolContext(parts: ToolContext): ToolContext {
  return Object.freeze({
    runId: parts.runId,
    conversationId: parts.conversationId,
    signal: parts.signal,
    logger: createLoggerFacade(parts.logger),
    clock: createClockFacade(parts.clock),
  });
}
