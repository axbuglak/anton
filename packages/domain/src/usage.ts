export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Absent when the provider does not report cost. Never estimated. */
  readonly costUsd?: number;
}
