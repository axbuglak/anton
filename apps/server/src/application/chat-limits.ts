/** Longest user message accepted, in UTF-16 code units: bounds the row size and the prompt. */
export const MAX_USER_TEXT_LENGTH = 32_000;

/**
 * Newest stored rows read for the prompt. It only bounds the database read: the context builder
 * decides what is sent, by token budget and after filtering (P3-05). Tool rows count here, so a
 * run with many tool calls uses up the read before it uses up the budget.
 */
export const HISTORY_READ_ROWS = 200;

/**
 * Longest a run may take in total. Just above the 10 minute stream cap of the IBM gateway adapter,
 * so a healthy adapter ends first, and still finite for a provider that never ends. It is the
 * hard bound of the whole agent loop: `maxWallClockMs` is checked between steps only, so a long
 * model call or tool can run past it until this deadline fires (ADR-0023).
 */
export const MAX_RUN_DURATION_MS = 11 * 60 * 1000;

/** Runs streaming at once. Stays below the bus run cap (50) so the bus never refuses a started run. */
export const MAX_CONCURRENT_RUNS = 8;
