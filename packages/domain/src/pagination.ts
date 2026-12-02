import { RepositoryError } from "./repository-errors.js";

export interface PageRequest {
  readonly limit?: number;
  /** Opaque to callers: only a `nextCursor` from an earlier page is valid. */
  readonly cursor?: string;
}

export interface Page<T> {
  readonly items: readonly T[];
  /** Null on the last page. */
  readonly nextCursor: string | null;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

// Out-of-range limits are rejected, not clamped: a silently smaller page would
// look like the end of the data to a caller that asked for more.
export function resolvePageLimit(limit?: number): number {
  if (limit === undefined) {
    return DEFAULT_PAGE_LIMIT;
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new RepositoryError("invalid_page_limit");
  }
  return limit;
}
