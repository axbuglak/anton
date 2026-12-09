import { afterEach, describe, expect, it } from "vitest";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { registerObsidianTools } from "../tools/obsidian-tools.js";
import { loadConfig } from "../config/load-config.js";
import { createFolderRules } from "./create-policy.js";

// A tool that writes files is only as safe as its folder check. This test fails when a new tool
// that holds `files.write` is registered without a declared folder rule (ADR-0037), so the gap is
// found by a test and not by a review.

/** Tools that hold a write permission but do not take a path, with the reason. */
const WRITE_TOOLS_WITHOUT_A_PATH: Readonly<Record<string, string>> = {};

const FILE_WRITE_PERMISSIONS = ["files.write"] as const;

const open: VaultFixture[] = [];
afterEach(async () => {
  for (const fixture of open.splice(0)) await fixture.close();
});

describe("folder rule coverage", () => {
  it("gives every production tool that holds files.write a declared folder rule", async () => {
    const vault = await createVaultFixture({ "A.md": "# A\n" }, [], ["Anton/Inbox"]);
    open.push(vault);
    const registry = createNativeToolRegistry("production");
    registerObsidianTools(registry, vault.memory);
    const rules = createFolderRules(
      loadConfig({
        OBSIDIAN_VAULT_PATH: vault.root,
        OBSIDIAN_WRITE_ENABLED: "true",
        OBSIDIAN_WRITABLE_FOLDERS: "Anton/Inbox",
      }),
    );
    const ruled = new Set(rules.map((rule) => rule.toolId));

    const writers = registry
      .list()
      .filter((tool) => tool.permissions.some((p) => FILE_WRITE_PERMISSIONS.includes(p as never)))
      .map((tool) => tool.id);

    expect(writers).toContain("obsidian.create");
    for (const id of writers) {
      expect(
        ruled.has(id) || Object.hasOwn(WRITE_TOOLS_WITHOUT_A_PATH, id),
        `${id} holds files.write and has no declared folder rule`,
      ).toBe(true);
    }
  });

  it("declares each rule on an argument the tool's schema really has", async () => {
    const vault = await createVaultFixture({ "A.md": "# A\n" }, [], ["Anton/Inbox"]);
    open.push(vault);
    const registry = createNativeToolRegistry("production");
    registerObsidianTools(registry, vault.memory);
    const rules = createFolderRules(
      loadConfig({
        OBSIDIAN_VAULT_PATH: vault.root,
        OBSIDIAN_WRITE_ENABLED: "true",
        OBSIDIAN_WRITABLE_FOLDERS: "Anton/Inbox",
      }),
    );

    for (const rule of rules) {
      const tool = registry.list().find((entry) => entry.id === rule.toolId);
      const properties = (tool?.inputSchema as { properties?: Record<string, unknown> }).properties;
      expect(properties, `${rule.toolId} is not registered`).toBeDefined();
      expect(Object.keys(properties ?? {})).toContain(rule.argument);
    }
  });
});
