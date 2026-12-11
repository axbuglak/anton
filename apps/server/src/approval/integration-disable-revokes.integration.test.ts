import { createSqliteIntegrationSettingsStore } from "@anton/database";
import type { JsonObject } from "@anton/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNativeIntegration,
  createObsidianIntegration,
} from "../integrations/builtin-integrations.js";
import { createIntegrationRegistry } from "../integrations/integration-registry.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// Switching a built-in integration off revokes the open approvals of its tools (L3 of the phase
// gate review). Real approval service, SQLite and integration registry; only the model is scripted.

const vaults: VaultFixture[] = [];
afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.close();
});

const CREATE_ARGS: JsonObject = { folder: "Anton/Inbox", title: "Trip", body: "Pack." };
const REMEMBER_ARGS: JsonObject = {
  content: "I prefer dark mode",
  category: "semantic",
  topic: "general",
};

function toolCall(name: string, args: JsonObject) {
  return [
    { type: "tool-call-complete", toolCall: { id: "call_1", name, arguments: args } },
    { type: "done", finishReason: "tool_calls" },
  ] as const;
}

async function pauseOn(session: Session, tool: string, args: JsonObject) {
  session.provider.enqueue([...toolCall(tool, args)]);
  const { runId } = session.ask("do it");
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  if (approval === undefined) throw new Error("no approval");
  expect(approval).toMatchObject({ status: "pending", toolId: tool });
  return approval.id;
}

async function setup() {
  const vault = await createVaultFixture({ "Garden.md": "# Garden\n" }, [], ["Anton/Inbox"]);
  vaults.push(vault);
  const session = createRig({ vault }).start();
  const clock = { now: () => new Date("2026-12-09T10:00:00.000Z") };
  const registry = createIntegrationRegistry({
    settings: createSqliteIntegrationSettingsStore(session.db),
    audit: session.audit,
    clock,
    registry: session.registry,
    integrations: [
      createNativeIntegration({ clock, registry: session.registry }),
      createObsidianIntegration({ clock, memory: vault.memory, watch: false }),
    ],
    revokeApprovalsForTool: (toolId) => {
      let revoked = 0;
      for (const row of session.services.repositories.approvals.listOpenByTool(toolId)) {
        if (session.stack.service.revoke(row.id).outcome === "decided") revoked += 1;
      }
      return revoked;
    },
  });
  registry.applyPersisted();
  const statusOf = (id: string) => session.services.repositories.approvals.get(id)?.status;
  return { session, registry, statusOf };
}

describe("disabling a built-in integration revokes its open approvals", () => {
  it("revokes the integration's approval, leaves another integration's alone, and re-enable does not resurrect it", async () => {
    const { session, registry, statusOf } = await setup();
    const obsidianApproval = await pauseOn(session, "obsidian.create", CREATE_ARGS);
    const nativeApproval = await pauseOn(session, "memory.remember", REMEMBER_ARGS);

    await registry.setEnabled("obsidian", false, "user");
    expect(statusOf(obsidianApproval)).toBe("revoked");
    expect(statusOf(nativeApproval)).toBe("pending");

    await registry.setEnabled("obsidian", true, "user");
    expect(statusOf(obsidianApproval)).toBe("revoked");
    // A revoked approval cannot be approved afterwards.
    expect(session.useCases.decideApproval(obsidianApproval, "approve", "user")).not.toMatchObject({
      outcome: "decided",
    });
    expect(statusOf(obsidianApproval)).toBe("revoked");
    expect(statusOf(nativeApproval)).toBe("pending");
  });

  it("the native group revokes its own approvals the same way", async () => {
    const { session, registry, statusOf } = await setup();
    const nativeApproval = await pauseOn(session, "memory.remember", REMEMBER_ARGS);
    await registry.setEnabled("native", false, "user");
    expect(statusOf(nativeApproval)).toBe("revoked");
  });
});
