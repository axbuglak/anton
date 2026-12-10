import type { JsonObject } from "@anton/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// The real engine, approval service, pipeline, loop and SQLite file with the audit trail wired in.
// Only the model is scripted.

const SECRET = "sk-AUDIT-CANARY-0123456789abcdef";
const vaults: VaultFixture[] = [];
afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.close();
});

const CREATE_ARGS: JsonObject = {
  folder: "Anton/Inbox",
  title: `Trip ${SECRET}`,
  body: `Pack the umbrella ${SECRET}. Zwiebelkuchen.`,
};

function toolCall(id: string, name: string, args: JsonObject) {
  return [
    { type: "tool-call-complete", toolCall: { id, name, arguments: args } },
    { type: "done", finishReason: "tool_calls" },
  ] as const;
}

async function vault(): Promise<VaultFixture> {
  const created = await createVaultFixture({ "Garden.md": "# Garden\n" }, [], ["Anton/Inbox"]);
  vaults.push(created);
  return created;
}

async function waitPaused(session: Session, runId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
}

function timeline(session: Session, runId: string): string[] {
  return session.audit.list({ runId, limit: 200 }).items.map((event) => event.type);
}

function approvalOf(session: Session, runId: string) {
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  if (approval === undefined) throw new Error("no approval");
  return approval;
}

describe("audit trail of the approval flow", () => {
  it("approve: records request, decision, consume, execution and finish in order", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved it."));
    const { runId } = session.ask(`save a note ${SECRET}`);
    await waitPaused(session, runId);
    const approval = approvalOf(session, runId);
    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(timeline(session, runId)).toContain("run.finished");
    });

    expect(timeline(session, runId)).toEqual([
      "run.started",
      "model.used",
      "policy.decision",
      "approval.created",
      "approval.decided",
      "policy.decision",
      "tool.requested",
      "approval.consumed",
      "tool.executed",
      "side_effect.outcome",
      "run.finished",
    ]);
    const events = session.audit.list({ runId, limit: 200 }).items;
    const decided = events.find((event) => event.type === "approval.decided");
    expect(decided).toMatchObject({
      actor: "user",
      resourceId: approval.id,
      metadata: { status: "approved", toolId: "obsidian.create" },
    });
    expect(events.find((event) => event.type === "run.finished")?.metadata).toMatchObject({
      status: "completed",
    });
    expect(
      events.filter((event) => event.type === "policy.decision").map((e) => e.metadata["decision"]),
    ).toEqual(["require_approval", "require_approval"]);
    // The approval summary quotes user text: only its length is stored.
    const created = events.find((event) => event.type === "approval.created");
    expect(created?.metadata["summaryLength"]).toBe(approval.summary.length);
    expect(Object.keys(created?.metadata ?? {})).not.toContain("summary");
  });

  it("reject: records the decision and no consume or execution", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Understood."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    session.useCases.decideApproval(approvalOf(session, runId).id, "reject", "user");
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(timeline(session, runId)).toContain("run.finished");
    });
    const types = timeline(session, runId);
    expect(types).toContain("approval.decided");
    expect(types).not.toContain("approval.consumed");
    expect(types).not.toContain("side_effect.outcome");
    const executed = session.audit
      .list({ runId, type: "tool.executed" })
      .items.map((event) => event.metadata["status"]);
    expect(executed).toEqual(["rejected"]);
  });

  it("expiry: records approval.expired from the sweep", async () => {
    const rig = createRig({ vault: await vault(), ttlMs: 60_000 });
    const session = rig.start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Not done."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    rig.clock.advance(61_000);
    session.useCases.sweepExpiredApprovals();
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(timeline(session, runId)).toContain("run.finished");
    });
    expect(timeline(session, runId)).toContain("approval.expired");
    expect(timeline(session, runId)).not.toContain("approval.consumed");
  });

  it("never stores a secret planted in arguments, the note, the summary or the prompt", async () => {
    const fixture = await vault();
    const rig = createRig({ vault: fixture });
    const session = rig.start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved it."));
    const { runId } = session.ask(`save a note ${SECRET}`);
    await waitPaused(session, runId);
    session.useCases.decideApproval(approvalOf(session, runId).id, "approve", "user");
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(timeline(session, runId)).toContain("run.finished");
    });
    const rows = JSON.stringify(
      session.db.prepare("SELECT * FROM audit_events").all(),
    );
    expect(rows).not.toContain(SECRET);
    expect(rows).not.toContain("Zwiebelkuchen");
    expect(rows).not.toContain("Anton/Inbox");
    // The canary legitimately exists in messages (user text), so the audit table and the API
    // output are scanned, not the whole file.
    expect(JSON.stringify(session.audit.list({ limit: 200 }))).not.toContain(SECRET);
  });
});
