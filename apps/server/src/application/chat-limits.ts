/** Longest user message accepted, in UTF-16 code units: bounds the row size and the prompt. */
export const MAX_USER_TEXT_LENGTH = 32_000;

/** Newest stored messages read for the prompt: bounds prompt size and cost per run. */
export const HISTORY_WINDOW_MESSAGES = 40;

/** Cap on the summed text length of the prompt history, so a few huge messages cannot flood it. */
export const HISTORY_MAX_CHARACTERS = 200_000;

/**
 * Longest a run may take in total. Just above the 10 minute stream cap of the IBM gateway adapter,
 * so a healthy adapter ends first, and still finite for a provider that never ends.
 */
export const MAX_RUN_DURATION_MS = 11 * 60 * 1000;

/** Runs streaming at once. Stays below the bus run cap (50) so the bus never refuses a started run. */
export const MAX_CONCURRENT_RUNS = 8;
