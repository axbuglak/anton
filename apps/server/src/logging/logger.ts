export type LogFields = Readonly<Record<string, unknown>>;

/** IDs that tie log lines to one request, agent run or cross-component operation. */
export type LogBindings = {
  readonly requestId?: string;
  readonly runId?: string;
  readonly correlationId?: string;
};

/** What the rest of the server depends on. The pino implementation stays in `create-logger.ts`. */
export interface Logger {
  debug(fields: LogFields, message: string): void;
  info(fields: LogFields, message: string): void;
  warn(fields: LogFields, message: string): void;
  error(fields: LogFields, message: string): void;
  child(bindings: LogBindings): Logger;
}

/** Where log lines go. Tests pass an in-memory sink. */
export interface LogSink {
  write(line: string): void;
}
