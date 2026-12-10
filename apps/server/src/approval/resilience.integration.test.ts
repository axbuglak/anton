import { existsSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@anton/domain";
import { parseAntonEvent } from "@anton/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeApprovalPayload } from "../application/send-message.js";
import { textScript } from "../application/chat-test-harness.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// What a hostile reviewer would try against pause and resume (ADR-0039): a cancel that lands
// while the call is being paused, a failed resume, a retried call that finds an old approval, and
// a resume that cannot be rebuilt. The real engine, service, pipeline and SQLite; a scripted model.

const vaults: VaultFixture[] = [];
afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.close();
});

const CREATE_ARGS: JsonObject = { folder: "Anton/Inbox", title: "Berlin trip", body: "Umbrella." };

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

function approvalsOf(session: Session, runId: string) {
  return session.services.repositories.approvals.listByRun(runId);
}

function chatOf(session: Session) {
  if (session.services.chat === undefined) throw new Error("no chat");
  return session.services.chat;
}

describe("a cancel that lands while the call is being paused", () => {
  it("ends the run cancelled, leaves no approval open and cannot be resumed by a later decision", async () => {
    const fixture = await vault();
    let cancelled = false;
    const rig = createRig({
      vault: fixture,
      beforePolicy: (runId, session) => {
        if (cancelled) return;
        cancelled = true;
        chatOf(session()).cancelRun(runId);
      },
    });
    const session = rig.start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await session.waitForTerminal(runId);

    expect(session.services.repositories.runs.get(runId)?.status).toBe("cancelled");
    expect(approvalsOf(session, runId).filter((row) => row.status === "pending")).toEqual([]);
    expect(session.events.map((event) => event.type)).not.toContain("approval.required");
    // A decision on whatever approval exists must not bring the run back.
    for (const approval of approvalsOf(session, runId)) {
      session.useCases.decideApproval(approval.id, "approve", "user");
    }
    expect(session.services.repositories.runs.get(runId)?.status).toBe("cancelled");
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });
});

describe("a retried call after a failed resume", () => {
  it("never runs on an old approved row: a fresh pending approval is required", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const [first] = approvalsOf(session, runId);
    if (first === undefined) throw new Error("no approval");
    // Decided, but the resume is never triggered (a crash between the decision and the resume).
    session.stack.service.decide(first.id, "approve", "user");
    expect(session.services.repositories.approvals.get(first.id)?.status).toBe("approved");

    // The gate is asked again for the identical call (the non-resume path of a retried call).
    const gate = session.stack.wiring.createGate({
      approvals: session.services.repositories.approvals,
      catalog: { get: () => ({ risk: "medium" }) } as never,
    });
    const again = gate.request({ runId, toolId: "obsidian.create", input: CREATE_ARGS });

    expect(again.kind).toBe("pending");
    if (again.kind !== "pending") return;
    expect(again.approval.approvalId).not.toBe(first.id);
    const rows = approvalsOf(session, runId);
    expect(rows.find((row) => row.id === first.id)?.status).toBe("revoked");
    expect(rows.find((row) => row.id === again.approval.approvalId)?.status).toBe("pending");
  });
});

describe("the approval event is always valid", () => {
  it("cleans a hostile summary so the strict client schema accepts it", () => {
    const hostile = `evil‮\u0000\nline ${"x".repeat(1000)}`;
    const cleaned = safeApprovalPayload({
      approvalId: "apr_1",
      callOrdinal: 1,
      toolId: "obsidian.create",
      risk: "medium" as const,
      summary: hostile,
      expiresAt: "2026-12-09T10:10:00.000Z",
    });

    const parsed = parseAntonEvent({
      type: "approval.required",
      version: 1,
      runId: "run_1",
      conversationId: "conv_1",
      seq: 1,
      timestamp: "2026-12-09T10:00:00.000Z",
      payload: cleaned,
    });

    expect(parsed.ok).toBe(true);
    expect(cleaned.summary.length).toBeLessThanOrEqual(300);
  });

  it("falls back to a fixed text when nothing printable is left", () => {
    expect(safeApprovalPayload({ summary: "‮\u0000" }).summary).toBe("Approval needed");
  });
});

describe("resume that cannot be rebuilt", () => {
  it("fails the run cleanly with a terminal event, revokes the approval and frees the conversation", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId, conversationId } = session.ask("save a note");
    await waitPaused(session, runId);
    const [approval] = approvalsOf(session, runId);
    if (approval === undefined) throw new Error("no approval");
    // Break the stored round: the paused call's message disappears from the rows.
    session.db.exec("PRAGMA foreign_keys = OFF");
    session.db
      .prepare("UPDATE messages SET status = 'failed' WHERE content_json LIKE '%obsidian.create%'")
      .run();

    const decided = session.useCases.decideApproval(approval.id, "approve", "user");

    expect(decided).toEqual({ outcome: "decided", status: "approved", resumed: false });
    await session.waitForTerminal(runId);
    expect(session.events.filter((event) => event.runId === runId).at(-1)?.type).toBe("run.failed");
    expect(session.services.repositories.runs.get(runId)?.status).toBe("failed");
    expect(chatOf(session).activeRunId(conversationId)).toBeNull();
    expect(approvalsOf(session, runId).every((row) => row.status !== "pending")).toBe(true);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });
});

describe("a decider in this process", () => {
  it("can resume the moment it sees approval.required (the slot is already free)", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved."));
    let result: unknown;
    session.services.bus.subscribe("run_pending", {
      onEvent: () => undefined,
      onClose: () => undefined,
    });
    const original = session.services.bus.publish.bind(session.services.bus);
    (session.services.bus as { publish: typeof original }).publish = (input) => {
      const event = original(input);
      if (event.type === "approval.required" && result === undefined) {
        result = session.useCases.decideApproval(event.payload.approvalId, "approve", "user");
      }
      return event;
    };
    const { runId } = session.ask("save a note");

    await session.waitForTerminal(runId);

    expect(result).toEqual({ outcome: "decided", status: "approved", resumed: true });
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(true);
  });
});
