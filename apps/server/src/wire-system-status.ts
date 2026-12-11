import { loadMigrations, type SqliteDatabase } from "@anton/database";
import type { Clock } from "@anton/domain";
import type { NotificationService } from "@anton/jobs";
import type { SystemApiDeps } from "./api/system-routes.js";
import type { AppConfig } from "./config/app-config.js";
import type { Logger } from "./logging/logger.js";
import { startDiskWatch, type DiskWatch } from "./system/disk-watch.js";
import { createDiskProbe } from "./system/disk-usage.js";
import type { ProviderMetrics } from "./system/provider-metrics.js";
import { checkReadiness, type WorkerLiveness } from "./system/readiness.js";
import { createSystemStatusReader, readSchemaVersion } from "./system/system-status.js";

export interface SystemStack {
  readonly api: SystemApiDeps;
  readonly diskWatch: DiskWatch;
}

/**
 * Wires readiness, the authenticated status and the disk watch over what already exists
 * (ADR-0064). The worker and the integration list are read through getters, because they are
 * built after the HTTP app. No durable state is added.
 */
export function wireSystemStatus(parts: {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly config: AppConfig;
  readonly version: string;
  readonly startedAtMs: number;
  readonly providerMetrics: ProviderMetrics;
  readonly providerConfigured: boolean;
  readonly worker: () => WorkerLiveness | undefined;
  readonly integrationStatuses: () => readonly string[];
  readonly notifications: Pick<NotificationService, "notifyIntegrationError">;
}): SystemStack {
  const expectedSchemaVersion = loadMigrations().at(-1)?.version ?? 0;
  const disk = createDiskProbe(parts.config.database.path);
  const readiness = () =>
    checkReadiness({
      pingDatabase: () => {
        parts.database.prepare("SELECT 1").get();
      },
      appliedSchemaVersion: () => readSchemaVersion(parts.database),
      expectedSchemaVersion,
      providerConfigured: parts.providerConfigured,
      worker: parts.worker,
      now: () => parts.clock.now().getTime(),
    });
  const status = createSystemStatusReader({
    database: parts.database,
    clock: parts.clock,
    startedAtMs: parts.startedAtMs,
    version: parts.version,
    disk,
    thresholds: parts.config.disk,
    provider: parts.providerMetrics,
    readiness,
    integrationStatuses: parts.integrationStatuses,
  });
  const diskWatch = startDiskWatch({
    probe: disk,
    thresholds: parts.config.disk,
    notify: (info) => {
      parts.notifications.notifyIntegrationError(info);
    },
    logger: parts.logger,
  });
  return {
    api: {
      readiness,
      status,
      onError: (code) => {
        parts.logger.error({ code }, "system status invalid");
      },
    },
    diskWatch,
  };
}
