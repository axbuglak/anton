import { afterEach, describe, expect, it, vi } from "vitest";
import { createNotificationService, createSqliteNotificationStore } from "@anton/jobs";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// The REAL pipeline pauses a run for approval; the hook tells the notification service.

const vaults: VaultFixture[] = [];
afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.close();
});

const SECRET_BODY = "private-body-canary-8841";

describe("approval needed notification", () => {
  it("a paused run produces one approval_needed notification with ids and a link, never the call", async () => {
    const vault = await createVaultFixture({ "Garden.md": "# Garden\n" }, [], ["Anton/Inbox"]);
    vaults.push(vault);
    // The hook is told before the service exists only if a run pauses early: it cannot, because
    // no run starts before `ask`.
    let notify: (info: { approvalId: string; toolId: string }) => void = () => undefined;
    const rig = createRig({
      vault,
      onApprovalRequired: (info) => {
        notify(info);
      },
    });
    const session: Session = rig.start();
    const service = createNotificationService({
      store: createSqliteNotificationStore(session.db),
      clock: { now: () => new Date("2026-12-09T10:00:00.000Z") },
      ids: createIdGenerator(),
      channels: [],
    });
    notify = (info) => {
      service.notifyApprovalNeeded(info);
    };
    session.provider.enqueue([
      {
        type: "tool-call-complete",
        toolCall: {
          id: "call_1",
          name: "obsidian.create",
          arguments: { folder: "Anton/Inbox", title: "Trip", body: SECRET_BODY },
        },
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
    const { runId } = session.ask("save a note");
    await vi.waitFor(() => {
      expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
    });
    await vi.waitFor(() => {
      expect(service.unreadCount()).toBe(1);
    });
    const [only] = service.list({ limit: 5 }).items;
    expect(only).toMatchObject({
      kind: "approval_needed",
      link: "/approvals",
      title: "Approval needed",
    });
    expect(only?.body).toContain("obsidian.create");
    const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
    expect(only?.body).toContain(approval?.id ?? "missing");
    expect(JSON.stringify(only)).not.toContain(SECRET_BODY);
    expect(JSON.stringify(only)).not.toContain("Trip");
    session.close();
  });

  it("a throwing hook never breaks the pause", async () => {
    const vault = await createVaultFixture({ "Garden.md": "# Garden\n" }, [], ["Anton/Inbox"]);
    vaults.push(vault);
    const session = createRig({
      vault,
      onApprovalRequired: () => {
        throw new Error("hook exploded");
      },
    }).start();
    session.provider.enqueue([
      {
        type: "tool-call-complete",
        toolCall: {
          id: "call_1",
          name: "obsidian.create",
          arguments: { folder: "Anton/Inbox", title: "Trip", body: "x" },
        },
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
    const { runId } = session.ask("save a note");
    await vi.waitFor(() => {
      expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
    });
    expect(session.logs.some((line) => line.includes("approval notification failed"))).toBe(true);
    expect(session.logs.join("\n")).not.toContain("hook exploded");
    session.close();
  });
});
