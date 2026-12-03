import type { JsonObject } from "@anton/domain";
import type { ToolLogger } from "@anton/tool-registry";

export interface BoundLogFields {
  readonly runId: string;
  readonly executionId?: string;
  readonly toolId?: string;
}

/**
 * Adds the run, execution and tool IDs to every line. The bound IDs are spread last, so a tool
 * that logs its own `runId` field cannot make a line look like it came from another run.
 */
export function createBoundLogger(base: ToolLogger, bound: BoundLogFields): ToolLogger {
  const boundFields: JsonObject = {
    runId: bound.runId,
    ...(bound.executionId === undefined ? {} : { executionId: bound.executionId }),
    ...(bound.toolId === undefined ? {} : { toolId: bound.toolId }),
  };
  const withBound = (fields: JsonObject): JsonObject => ({ ...fields, ...boundFields });
  return {
    debug: (fields, message) => {
      base.debug(withBound(fields), message);
    },
    info: (fields, message) => {
      base.info(withBound(fields), message);
    },
    warn: (fields, message) => {
      base.warn(withBound(fields), message);
    },
    error: (fields, message) => {
      base.error(withBound(fields), message);
    },
  };
}
