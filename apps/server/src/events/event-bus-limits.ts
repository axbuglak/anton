/** Per-run cap on buffered events. The oldest are dropped first, and `seq` keeps counting. */
export const MAX_BUFFERED_EVENTS_PER_RUN = 8_192;

/** Per-run cap on the UTF-8 bytes of buffered event JSON. A newest event over the cap is still kept alone. */
export const MAX_BUFFERED_BYTES_PER_RUN = 1_048_576;

/** How long a finished run stays replayable for clients that reconnect. */
export const RUN_RETENTION_AFTER_TERMINAL_MS = 300_000;

/**
 * Runs held at once. Finished runs are dropped to make room (earliest finished first), live runs
 * never are. With the byte cap above the worst case is 50 MiB of event JSON, which is bounded
 * and fine for one personal server, while 100 runs would double it for no real use.
 */
export const MAX_RETAINED_RUNS = 50;

export interface EventBusLimits {
  readonly maxBufferedEventsPerRun: number;
  readonly maxBufferedBytesPerRun: number;
  readonly runRetentionAfterTerminalMs: number;
  readonly maxRetainedRuns: number;
}

export const DEFAULT_EVENT_BUS_LIMITS: EventBusLimits = {
  maxBufferedEventsPerRun: MAX_BUFFERED_EVENTS_PER_RUN,
  maxBufferedBytesPerRun: MAX_BUFFERED_BYTES_PER_RUN,
  runRetentionAfterTerminalMs: RUN_RETENTION_AFTER_TERMINAL_MS,
  maxRetainedRuns: MAX_RETAINED_RUNS,
};

/** Merges overrides into the defaults and rejects anything but a positive safe integer. */
export function resolveEventBusLimits(overrides: Partial<EventBusLimits> = {}): EventBusLimits {
  const limits = { ...DEFAULT_EVENT_BUS_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Event bus limit ${name} must be a positive integer.`);
    }
  }
  return limits;
}
