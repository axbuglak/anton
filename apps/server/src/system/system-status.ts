import type { SqliteDatabase } from "@anton/database";
import type { Clock } from "@anton/domain";
import type { Readiness, SystemStatus } from "@anton/shared";
import { evaluateDisk, type DiskProbe } from "./disk-usage.js";
import type { DiskConfig } from "../config/app-config.js";
import type { ProviderMetrics } from "./provider-metrics.js";

const MS_PER_SECOND = 1_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const JOB_STATUSES = [
  "queued",
  "scheduled",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export interface SystemStatusDeps {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly startedAtMs: number;
  readonly version: string;
  readonly disk: DiskProbe;
  readonly thresholds: DiskConfig;
  readonly provider: ProviderMetrics;
  readonly readiness: () => Readiness;
  /** The closed status word of every integration (`ok`, `degraded`, ...). Never health detail. */
  readonly integrationStatuses: () => readonly string[];
  /** Null when logs go to stdout only. */
  readonly logBytes?: () => number | null;
  /** Injected for tests; defaults to the process. */
  readonly memoryUsage?: () => NodeJS.MemoryUsage;
}

function countOf(row: Record<string, unknown> | undefined): number {
  const value = row?.["n"];
  return typeof value === "number" ? value : 0;
}

/** The newest applied migration version, or null when the table cannot be read. */
export function readSchemaVersion(database: SqliteDatabase): number | null {
  try {
    const value = database.prepare("SELECT MAX(version) AS n FROM schema_migrations").get()?.["n"];
    return typeof value === "number" ? value : null;
  } catch {
    return null;
  }
}

function jobsByStatus(database: SqliteDatabase): SystemStatus["jobs"]["byStatus"] {
  const counts = Object.fromEntries(JOB_STATUSES.map((status) => [status, 0])) as Record<
    (typeof JOB_STATUSES)[number],
    number
  >;
  const rows = database.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all();
  for (const row of rows) {
    const status = JOB_STATUSES.find((candidate) => candidate === row["status"]);
    if (status !== undefined) counts[status] = countOf(row);
  }
  return counts;
}

function tally(words: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const word of words) out[word] = (out[word] ?? 0) + 1;
  return out;
}

/**
 * Reads what the system already knows (ADR-0064). It adds no durable state: counters live in
 * memory and reset on restart. Every field is a number or a closed word, so nothing here can
 * carry a secret, a path or a payload.
 */
export function createSystemStatusReader(deps: SystemStatusDeps): () => SystemStatus {
  const memoryUsage = deps.memoryUsage ?? (() => process.memoryUsage());
  return () => {
    const nowMs = deps.clock.now().getTime();
    const usage = deps.disk.read();
    const byStatus = jobsByStatus(deps.database);
    const since = new Date(nowMs - MS_PER_DAY).toISOString();
    const deadLetters = countOf(
      deps.database
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'failed' AND finished_at >= ?")
        .get(since),
    );
    const memory = memoryUsage();
    const integrationWords = deps.integrationStatuses();
    return {
      uptimeSeconds: Math.max(0, Math.floor((nowMs - deps.startedAtMs) / MS_PER_SECOND)),
      build: {
        version: deps.version,
        nodeMajor: Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10),
      },
      schemaVersion: readSchemaVersion(deps.database),
      readiness: deps.readiness(),
      memory: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
      },
      disk: {
        ...usage,
        logBytes: deps.logBytes?.() ?? null,
        warnings: [...evaluateDisk(usage, deps.thresholds)],
      },
      jobs: { byStatus, failedTotal: byStatus.failed, deadLettersLast24h: deadLetters },
      provider: deps.provider.snapshot(),
      integrations: { total: integrationWords.length, byStatus: tally(integrationWords) },
    };
  };
}
