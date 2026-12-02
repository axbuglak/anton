import type { RootOptions } from "react-dom/client";

const LOG_PREFIX = "Anton UI error:";

// Only the class of failure is logged. An error message or stack can carry user content.
function logErrorName(error: unknown): void {
  console.error(LOG_PREFIX, error instanceof Error ? error.name : "UnknownError");
}

/**
 * React's default handlers print the message and the component stack of every render error.
 * Production replaces all three with a name-only log. Development keeps the defaults, because
 * the full detail is what a developer needs.
 */
export function createRootOptions(isDev: boolean): RootOptions {
  if (isDev) return {};
  return {
    onCaughtError: logErrorName,
    onUncaughtError: logErrorName,
    onRecoverableError: logErrorName,
  };
}
