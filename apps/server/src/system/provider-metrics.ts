import type { CallEvent } from "@anton/model-providers";

const DEFAULT_SAMPLE_CAPACITY = 200;
const MAX_ERROR_KINDS = 20;
const OTHER_KIND = "other";
const KIND_PATTERN = /^[a-z0-9_]{1,40}$/;
const HTTP_ERROR_FROM = 400;
const P50 = 0.5;
const P95 = 0.95;

export interface ProviderMetricsSnapshot {
  /** UTC ISO time the counters started: the process start. A restart resets everything here. */
  readonly since: string;
  readonly calls: number;
  readonly errors: number;
  readonly errorsByKind: Readonly<Record<string, number>>;
  readonly latencyMs: {
    readonly samples: number;
    readonly p50: number | null;
    readonly p95: number | null;
  };
}

export interface ProviderMetrics {
  /** Feeds the provider's call hook. Reads closed fields only: never a prompt, URL or header. */
  record(event: CallEvent): void;
  snapshot(): ProviderMetricsSnapshot;
}

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(sorted.length * fraction));
  return sorted[rank - 1] ?? null;
}

/** A provider error kind is a closed word. Anything else is counted under `other`. */
function kindOf(event: CallEvent): string | undefined {
  if (event.errorKind !== undefined)
    return KIND_PATTERN.test(event.errorKind) ? event.errorKind : OTHER_KIND;
  if (event.status !== undefined && event.status >= HTTP_ERROR_FROM)
    return `http_${String(event.status)}`;
  return undefined;
}

/**
 * In-memory counters and a bounded ring of recent latencies (ADR-0064). One event is one attempt,
 * so a retried call counts more than once. It adds no durable state and resets on restart.
 */
export function createProviderMetrics(options: {
  readonly now: () => Date;
  readonly capacity?: number;
}): ProviderMetrics {
  const capacity = options.capacity ?? DEFAULT_SAMPLE_CAPACITY;
  const since = options.now().toISOString();
  const latencies: number[] = [];
  const byKind = new Map<string, number>();
  let calls = 0;
  let errors = 0;
  return {
    record: (event) => {
      calls += 1;
      if (Number.isFinite(event.latencyMs) && event.latencyMs >= 0) {
        latencies.push(Math.round(event.latencyMs));
        if (latencies.length > capacity) latencies.shift();
      }
      const kind = kindOf(event);
      if (kind === undefined) return;
      errors += 1;
      // Bounded: a hostile or buggy kind stream cannot grow the map.
      const key = byKind.has(kind) || byKind.size < MAX_ERROR_KINDS ? kind : OTHER_KIND;
      byKind.set(key, (byKind.get(key) ?? 0) + 1);
    },
    snapshot: () => {
      const sorted = [...latencies].sort((a, b) => a - b);
      return {
        since,
        calls,
        errors,
        errorsByKind: Object.fromEntries(byKind),
        latencyMs: {
          samples: sorted.length,
          p50: percentile(sorted, P50),
          p95: percentile(sorted, P95),
        },
      };
    },
  };
}
