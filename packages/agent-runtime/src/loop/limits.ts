/** Hard bounds of one agent run (spec 6.3). Every field is validated before a run starts. */
export interface AgentLimits {
  /** Model calls that may follow a tool round. The first model call is not counted. */
  readonly maxToolRounds: number;
  /** Tool calls the run may execute in total, rejected ones included. */
  readonly maxToolExecutions: number;
  /** Total time of the run, from `startedAtMs`. */
  readonly maxWallClockMs: number;
  /** Re-sends of a model call that failed with a retryable error before any output. */
  readonly maxTransientRetries: number;
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxToolRounds: 8,
  maxToolExecutions: 16,
  maxWallClockMs: 300_000,
  // 0: the gateway adapter already retries (IBM_GATEWAY_MAX_RETRIES); a loop retry would stack billed requests.
  maxTransientRetries: 0,
};

interface Range {
  readonly min: number;
  readonly max: number;
}

/** Inclusive bounds of each limit, shared by `assertValidLimits` and the config parser. */
export const AGENT_LIMIT_RANGES: Readonly<Record<keyof AgentLimits, Range>> = {
  maxToolRounds: { min: 1, max: 32 },
  maxToolExecutions: { min: 1, max: 128 },
  maxWallClockMs: { min: 1000, max: 600_000 },
  maxTransientRetries: { min: 0, max: 3 },
};

/** Wait before a transient retry, scheduled through the injected `Scheduler`. */
export const RETRY_DELAY_MS = 1000;

/** Which limit ended a run early. Stored nowhere: it only shapes the closing notice. */
export type LimitKind = "max_tool_rounds" | "max_tool_executions" | "max_wall_clock";

const INVALID_LIMITS_MESSAGE = "Agent limits are invalid.";

function isWithinRange(value: unknown, range: Range): boolean {
  return (
    Number.isSafeInteger(value) && (value as number) >= range.min && (value as number) <= range.max
  );
}

/**
 * Throws `RangeError` with a fixed message (no values echoed) when a limit is missing, not a
 * safe integer, or outside `AGENT_LIMIT_RANGES`.
 */
export function assertValidLimits(limits: AgentLimits): void {
  const names = Object.keys(AGENT_LIMIT_RANGES) as (keyof AgentLimits)[];
  for (const name of names) {
    if (!isWithinRange(limits[name], AGENT_LIMIT_RANGES[name])) {
      throw new RangeError(INVALID_LIMITS_MESSAGE);
    }
  }
}
