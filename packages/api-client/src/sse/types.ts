import type { ClearTimer, FetchLike, SetTimer } from "../types.js";

/** Everything the SSE reader needs from its environment, injected so tests control it. */
export interface SseDeps {
  readonly baseUrl: string;
  readonly fetch: FetchLike;
  readonly random: () => number;
  readonly setTimer: SetTimer;
  readonly clearTimer: ClearTimer;
}
