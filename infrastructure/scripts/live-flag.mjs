// Decides from ANTON_LIVE_TESTS whether `pnpm test:live` runs. Kept apart from
// vitest.live.config.ts so the rule is unit-testable without loading a .env file.

export const LIVE_FLAG_NAME = "ANTON_LIVE_TESTS";
export const LIVE_NOT_RUN_NOTICE = `live tests NOT run (set ${LIVE_FLAG_NAME}=1)`;

/**
 * "1" runs the live tests, unset, empty and "0" skip them. Anything else ("true", "yes") is a
 * mistake that would otherwise end in a green run with every test skipped, so it throws.
 *
 * @param {string | undefined} value
 * @returns {"run" | "skip"}
 */
export function parseLiveFlag(value) {
  if (value === undefined || value === "" || value === "0") {
    return "skip";
  }
  if (value === "1") {
    return "run";
  }
  throw new Error(`${LIVE_FLAG_NAME} must be 1 to run live tests`);
}
