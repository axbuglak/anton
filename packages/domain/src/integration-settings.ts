import { RepositoryError } from "./repository-errors.js";

/**
 * The user's enable/disable choices for integrations and their tools (P6-04, ADR-0047). Flags
 * only: no secret, no description, no argument. A row with `toolId: null` is the integration
 * itself. The config file stays the baseline: a row can only switch off what the config allows.
 */
export interface IntegrationSetting {
  /** A fixed label (`native`, `obsidian`, `web_search`) or `mcp.<server id>`. */
  readonly integrationId: string;
  /** A tool id, or null for the integration itself. */
  readonly toolId: string | null;
  readonly enabled: boolean;
  /** UTC ISO. */
  readonly updatedAt: string;
}

export interface IntegrationSettingsStore {
  /** Every stored choice, sorted by integration id and then tool id (null first). */
  list(): readonly IntegrationSetting[];
  /**
   * Upserts one choice. `inTransaction` runs inside the same write transaction, after the write:
   * if it throws, the write is rolled back and the error is rethrown. Used to put the audit row in
   * the same transaction as the change (ADR-0041, fail closed).
   */
  save(setting: IntegrationSetting, inTransaction?: () => void): void;
}

const INTEGRATION_ID = /^[a-z][a-z0-9_.-]{0,63}$/;
const TOOL_ID = /^[a-z][a-z0-9_.]{0,63}$/;

function isIsoUtc(value: string): boolean {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

/** Throws `RepositoryError("invalid_integration_setting")` and never echoes a value. */
export function assertValidIntegrationSetting(setting: IntegrationSetting): void {
  const toolOk = setting.toolId === null || TOOL_ID.test(setting.toolId);
  if (
    !INTEGRATION_ID.test(setting.integrationId) ||
    !toolOk ||
    typeof setting.enabled !== "boolean" ||
    !isIsoUtc(setting.updatedAt)
  ) {
    throw new RepositoryError("invalid_integration_setting");
  }
}

/** Binary order by integration id, then tool id with the integration row first. */
export function compareIntegrationSettings(
  left: IntegrationSetting,
  right: IntegrationSetting,
): number {
  if (left.integrationId !== right.integrationId) {
    return left.integrationId < right.integrationId ? -1 : 1;
  }
  const a = left.toolId ?? "";
  const b = right.toolId ?? "";
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
