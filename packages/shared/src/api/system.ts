import { z } from "zod";

// Readiness and system status (P10-03, ADR-0064). Closed words and numbers only: no error text,
// no path, no env value, no payload. The schemas are strict so a new field is a deliberate edit.

export const READINESS_CHECK_NAMES = ["database", "migrations", "provider", "worker"] as const;
export type ReadinessCheckName = (typeof READINESS_CHECK_NAMES)[number];

/** `n/a`: the part is not configured (a worker that is switched off), which is not a failure. */
export const readinessCheckResultSchema = z.enum(["ok", "fail", "n/a"]);
export type ReadinessCheckResult = z.infer<typeof readinessCheckResultSchema>;

export const readinessSchema = z.strictObject({
  status: z.enum(["ready", "not_ready"]),
  checks: z.strictObject({
    database: readinessCheckResultSchema,
    migrations: readinessCheckResultSchema,
    provider: readinessCheckResultSchema,
    worker: readinessCheckResultSchema,
  }),
});
export type Readiness = z.infer<typeof readinessSchema>;

/** The PUBLIC readiness body: the status word only. Per-check detail is in /system/status. */
export const publicReadinessSchema = z.strictObject({ status: readinessSchema.shape.status });
export type PublicReadiness = z.infer<typeof publicReadinessSchema>;

export const DISK_WARNING_CODES = ["db_size", "wal_size", "free_space"] as const;
export type DiskWarningCode = (typeof DISK_WARNING_CODES)[number];

const count = z.number().int().min(0);

export const systemStatusSchema = z.strictObject({
  uptimeSeconds: count,
  /** The package version, and the Node major version of the runtime. */
  build: z.strictObject({ version: z.string().max(32), nodeMajor: count }),
  schemaVersion: count.nullable(),
  readiness: readinessSchema,
  memory: z.strictObject({ rssBytes: count, heapUsedBytes: count, heapTotalBytes: count }),
  disk: z.strictObject({
    dbBytes: count.nullable(),
    walBytes: count.nullable(),
    /** Null: logs go to stdout and Docker or the host rotates them. */
    logBytes: count.nullable(),
    freeBytes: count.nullable(),
    freePercent: z.number().min(0).max(100).nullable(),
    warnings: z.array(z.enum(DISK_WARNING_CODES)),
  }),
  jobs: z.strictObject({
    /** Job counts by status. Statuses with no job are listed with 0. */
    byStatus: z.strictObject({
      queued: count,
      scheduled: count,
      running: count,
      awaiting_approval: count,
      succeeded: count,
      failed: count,
      cancelled: count,
    }),
    failedTotal: count,
    deadLettersLast24h: count,
  }),
  provider: z.strictObject({
    /** In memory since the process started: a restart resets these. */
    since: z.iso.datetime(),
    calls: count,
    errors: count,
    errorsByKind: z.record(z.string().regex(/^[a-z0-9_]{1,40}$/), count),
    latencyMs: z.strictObject({
      samples: count,
      p50: count.nullable(),
      p95: count.nullable(),
    }),
  }),
  integrations: z.strictObject({
    total: count,
    byStatus: z.record(z.string().regex(/^[a-z_]{1,32}$/), count),
  }),
});
export type SystemStatus = z.infer<typeof systemStatusSchema>;
