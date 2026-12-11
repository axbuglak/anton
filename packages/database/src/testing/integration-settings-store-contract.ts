import { RepositoryError, type IntegrationSettingsStore } from "@anton/domain";
import { describe, expect, it } from "vitest";

const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";

/** One behavior for every implementation of the integration settings store (ADR-0047). */
export function runIntegrationSettingsStoreContract(
  name: string,
  create: () => IntegrationSettingsStore,
): void {
  describe(`IntegrationSettingsStore (${name})`, () => {
    it("starts empty and returns rows sorted, the integration row before its tools", () => {
      const store = create();
      expect(store.list()).toEqual([]);
      store.save({
        integrationId: "obsidian",
        toolId: "obsidian.read",
        enabled: false,
        updatedAt: AT,
      });
      store.save({ integrationId: "native", toolId: null, enabled: false, updatedAt: AT });
      store.save({ integrationId: "obsidian", toolId: null, enabled: false, updatedAt: AT });
      expect(store.list().map((row) => `${row.integrationId}|${row.toolId ?? "-"}`)).toEqual([
        "native|-",
        "obsidian|-",
        "obsidian|obsidian.read",
      ]);
    });

    it("upserts: the same key is replaced, not duplicated", () => {
      const store = create();
      store.save({ integrationId: "native", toolId: null, enabled: false, updatedAt: AT });
      store.save({ integrationId: "native", toolId: null, enabled: true, updatedAt: LATER });
      expect(store.list()).toEqual([
        { integrationId: "native", toolId: null, enabled: true, updatedAt: LATER },
      ]);
    });

    it("rolls the write back when the in-transaction hook throws", () => {
      const store = create();
      store.save({ integrationId: "native", toolId: null, enabled: true, updatedAt: AT });
      expect(() => {
        store.save(
          { integrationId: "native", toolId: null, enabled: false, updatedAt: LATER },
          () => {
            throw new Error("audit failed");
          },
        );
      }).toThrow("audit failed");
      expect(store.list()[0]).toMatchObject({ enabled: true, updatedAt: AT });
      expect(() => {
        store.save(
          { integrationId: "obsidian", toolId: null, enabled: false, updatedAt: AT },
          () => {
            throw new Error("audit failed");
          },
        );
      }).toThrow();
      expect(store.list()).toHaveLength(1);
    });

    it.each([
      { integrationId: "Native", toolId: null },
      { integrationId: "native", toolId: "Bad Tool" },
      { integrationId: "", toolId: null },
      { integrationId: "a".repeat(65), toolId: null },
      { integrationId: "native", toolId: "x".repeat(65) },
    ])("refuses an invalid id %j with a fixed code", (ids) => {
      const store = create();
      expect(() => {
        store.save({ ...ids, enabled: true, updatedAt: AT });
      }).toThrow(expect.objectContaining({ code: "invalid_integration_setting" }));
      expect(() => {
        store.save({
          integrationId: "native",
          toolId: null,
          enabled: true,
          updatedAt: "yesterday",
        });
      }).toThrow(RepositoryError);
    });
  });
}
