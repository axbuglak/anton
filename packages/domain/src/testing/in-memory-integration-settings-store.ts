import {
  assertValidIntegrationSetting,
  compareIntegrationSettings,
} from "../integration-settings.js";
import type { IntegrationSetting, IntegrationSettingsStore } from "../integration-settings.js";

/** Same observable behavior as the SQLite store, including the rollback when the hook throws. */
export function createInMemoryIntegrationSettingsStore(): IntegrationSettingsStore {
  const rows = new Map<string, IntegrationSetting>();
  const keyOf = (setting: IntegrationSetting): string =>
    `${setting.integrationId}\u0000${setting.toolId ?? ""}`;
  return {
    list: () => [...rows.values()].map((row) => ({ ...row })).sort(compareIntegrationSettings),
    save(setting, inTransaction) {
      assertValidIntegrationSetting(setting);
      const key = keyOf(setting);
      const previous = rows.get(key);
      rows.set(key, { ...setting });
      try {
        inTransaction?.();
      } catch (error) {
        if (previous === undefined) rows.delete(key);
        else rows.set(key, previous);
        throw error;
      }
    },
  };
}
