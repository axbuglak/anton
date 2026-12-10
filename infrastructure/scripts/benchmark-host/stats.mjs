// Pure statistics for the host benchmark (P10-05). No I/O.

const DECIMALS = 2;

/** Rounds to two decimals so result files stay small and comparable. */
export function round(value) {
  const factor = 10 ** DECIMALS;
  return Math.round(value * factor) / factor;
}

/**
 * Nearest-rank percentile of an ascending array, fraction in (0, 1].
 * Nearest rank always returns a measured sample, never an interpolated one.
 *
 * @param {readonly number[]} sorted
 * @param {number} fraction
 */
export function percentile(sorted, fraction) {
  if (sorted.length === 0) throw new RangeError("percentile of an empty sample");
  if (!(fraction > 0 && fraction <= 1)) throw new RangeError("fraction must be in (0, 1]");
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * @param {readonly number[]} samples
 * @returns {{count: number, min: number, mean: number, p50: number, p95: number, max: number}}
 */
export function summarize(samples) {
  if (samples.length === 0) throw new RangeError("summary of an empty sample");
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    min: round(sorted[0]),
    mean: round(total / sorted.length),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]),
  };
}
