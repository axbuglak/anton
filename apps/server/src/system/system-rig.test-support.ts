import type { SqliteDatabase } from "@anton/database";
import { loadMigrations } from "@anton/database";
import { DEFAULT_DISK_CONFIG } from "../config/app-config.js";
import type { SystemApiDeps } from "../api/system-routes.js";
import { createDiskProbe } from "./disk-usage.js";
import { createProviderMetrics } from "./provider-metrics.js";
import { checkReadiness } from "./readiness.js";
import { createSystemStatusReader, readSchemaVersion } from "./system-status.js";

/** Test-only: the system routes over a harness database, with a fresh worker and no integrations. */
export function systemApiFor(database: SqliteDatabase): SystemApiDeps {
  const clock = { now: () => new Date() };
  const readiness = () =>
    checkReadiness({
      pingDatabase: () => {
        database.prepare("SELECT 1").get();
      },
      appliedSchemaVersion: () => readSchemaVersion(database),
      expectedSchemaVersion: loadMigrations().at(-1)?.version ?? 0,
      providerConfigured: true,
      worker: () => undefined,
      now: () => Date.now(),
    });
  const status = createSystemStatusReader({
    database,
    clock,
    startedAtMs: Date.now(),
    version: "0.0.0-test",
    disk: createDiskProbe(":memory:"),
    thresholds: DEFAULT_DISK_CONFIG,
    provider: createProviderMetrics({ now: () => clock.now() }),
    readiness,
    integrationStatuses: () => [],
  });
  return { readiness, status };
}
