import { createHash } from "node:crypto";
import { createRedactor } from "@anton/agent-runtime";
import { migrateDatabase, openDatabase, createSqliteMemoryRepository } from "@anton/database";
import { createScheduleService, createSqliteScheduleStore } from "@anton/jobs";
import { createMemoryRecordService } from "@anton/memory";
import { createInMemoryChatRepositories } from "@anton/domain";
import { createBraveSearchProvider } from "@anton/integration-web-search";
import { afterEach, describe, expect, it } from "vitest";
import { createSecretGuard } from "../memory/secret-guard.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { registerMemoryTools } from "../tools/memory-tools.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { registerObsidianTools } from "../tools/obsidian-tools.js";
import { registerScheduleTools } from "../tools/schedule-tools.js";
import { createWebSearchTool } from "../tools/web-search.js";
import { assembleToolSnapshot } from "./tool-metadata-snapshot.test-support.js";

// The tool ids, risk, permissions and schemas the server registers, pinned before the P7-06
// retrofit (ADR-0056). The golden file was generated from the code BEFORE it moved onto the
// Integration contract: a retrofit that changes any tool fails here.
const fixtures: VaultFixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

describe("registered tool metadata", () => {
  it("is exactly what it was before the integration retrofit", async () => {
    const vault = await createVaultFixture({ "A.md": "# A\n" }, [], ["Anton"]);
    fixtures.push(vault);
    const db = openDatabase({ path: ":memory:" });
    migrateDatabase(db);
    const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
    const registry = createNativeToolRegistry("development", { includeDevTools: true });
    registerObsidianTools(registry, vault.memory);
    registry.register(
      createWebSearchTool({
        provider: createBraveSearchProvider({ apiKey: "BSA-test-key-0123456789" }),
      }),
    );
    const memory = createMemoryRecordService({
      repository: createSqliteMemoryRepository(db, {
        clock,
        ids: { next: (prefix: string) => `${prefix}_x` },
        hashContent: (text) => createHash("sha256").update(text).digest("hex"),
      }),
      looksLikeSecret: createSecretGuard(createRedactor({ literals: [] })),
    });
    registerMemoryTools(registry, {
      memory,
      repositories: createInMemoryChatRepositories({
        clock,
        ids: { next: (prefix: string) => `${prefix}_x` },
      }),
      rememberEnabled: true,
    });
    registerScheduleTools(
      registry,
      createScheduleService({
        store: createSqliteScheduleStore(db, { clock, ids: { next: (p: string) => `${p}_x` } }),
        clock,
      }),
    );
    db.close();
    await expect(
      `${JSON.stringify(assembleToolSnapshot(registry), null, 2)}\n`,
    ).toMatchFileSnapshot("./__golden__/registered-tools.json");
  });
});
