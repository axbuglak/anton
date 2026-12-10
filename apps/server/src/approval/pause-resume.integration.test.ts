import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@anton/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// The REAL engine, approval service, gate, pipeline, loop and SQLite file. Only the model is
// scripted. "Restart" = building the whole composition again over the same database file.

const vaults: VaultFixture[] = [];
afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.close();
});

const CREATE_ARGS: JsonObject = {
  folder: "Anton/Inbox",
  title: "Berlin trip",
  body: "Pack the umbrella. Zwiebelkuchen is a must.",
};
const REMEMBER_ARGS: JsonObject = {
  content: "I prefer dark mode",
  category: "semantic",
  topic: "general",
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

function pendingApprovalOf(session: Session, runId: string) {
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  if (approval === undefined) throw new Error("no approval");
  return approval;
}

async function waitPaused(session: Session, runId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
}

function requireChat(session: Session) {
  if (session.services.chat === undefined) throw new Error("no chat");
  return session.services.chat;
}

function types(session: Session, runId: string): string[] {
  return session.events.filter((event) => event.runId === runId).map((event) => event.type);
}

describe("pause", () => {
  it("pauses durably, holds nothing open, and publishes approval.required with a server summary", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId } = session.ask("save a note about Berlin");
    await waitPaused(session, runId);

    const chat = requireChat(session);
    // No slot is held: the run is paused in storage only.
    expect(
      chat.activeRunId(session.services.repositories.runs.get(runId)?.conversationId ?? ""),
    ).toBe(runId);
    const approval = pendingApprovalOf(session, runId);
    expect(approval).toMatchObject({ status: "pending", toolId: "obsidian.create" });
    expect(approval.summary).toContain('Folder: "Anton/Inbox"');
    expect(approval.summary).toContain("Body: ");
    expect(approval.summary).not.toContain("Zwiebelkuchen");
    const required = session.events.find((event) => event.type === "approval.required");
    expect(required).toMatchObject({
      payload: { approvalId: approval.id, toolId: "obsidian.create", risk: "medium" },
    });
    expect(types(session, runId)).not.toContain("run.completed");
    // Nothing ran, nothing was written, and no execution row exists yet.
    expect(session.services.repositories.toolExecutions.listByRun(runId)).toEqual([]);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });
});

describe("approve and continue", () => {
  it("runs the call once after approval, appends the result and lets the model finish", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved it."));
    const { runId } = session.ask("save a note about Berlin");
    await waitPaused(session, runId);
    const approval = pendingApprovalOf(session, runId);

    const decided = session.useCases.decideApproval(approval.id, "approve", "user");
    expect(decided).toEqual({ outcome: "decided", status: "approved", resumed: true });
    await session.waitForTerminal(runId);

    expect(session.services.repositories.runs.get(runId)?.status).toBe("completed");
    expect(readFileSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"), "utf8")).toContain(
      "Zwiebelkuchen",
    );
    const executions = session.services.repositories.toolExecutions.listByRun(runId);
    expect(executions.map((entry) => [entry.toolId, entry.status])).toEqual([
      ["obsidian.create", "succeeded"],
    ]);
    expect(session.services.repositories.approvals.get(approval.id)).toMatchObject({
      status: "consumed",
      toolExecutionId: executions[0]?.id,
    });
    expect(types(session, runId)).toEqual(
      expect.arrayContaining(["approval.required", "approval.decided", "tool.completed"]),
    );
    // The model's second request carries the real result.
    const toolMessage = JSON.stringify(
      session.provider.requests.at(-1)?.messages.findLast((message) => message.role === "tool"),
    );
    expect(toolMessage).toContain("Anton/Inbox/Berlin trip.md");
    expect(session.services.repositories.runs.listTransitions(runId).map((t) => t.to)).toEqual(
      expect.arrayContaining([
        "awaiting_approval",
        "tool_running",
        "continuing_model",
        "completed",
      ]),
    );
  });

  it("memory.remember end to end through an approval, with one fixed text for the model", async () => {
    const session = createRig().start();
    session.provider.enqueue([...toolCall("call_1", "memory.remember", REMEMBER_ARGS)]);
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("Remember that I prefer dark mode");
    await waitPaused(session, runId);
    const approval = pendingApprovalOf(session, runId);
    expect(approval.summary).toContain("Category: semantic");
    expect(approval.summary).not.toContain("dark mode");

    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);

    expect(session.memory.list({}, {}).items).toHaveLength(1);
    const text = JSON.stringify(
      session.provider.requests.at(-1)?.messages.findLast((message) => message.role === "tool"),
    );
    expect(text).toContain("handed to the application");
    expect(text).not.toContain("mem_");
  });
});

describe("reject, expire and continue", () => {
  it("tells the model the user declined, and the model continues without a side effect", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Understood, not saved."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingApprovalOf(session, runId);

    expect(session.useCases.decideApproval(approval.id, "reject", "user")).toEqual({
      outcome: "decided",
      status: "rejected",
      resumed: true,
    });
    await session.waitForTerminal(runId);

    expect(session.services.repositories.runs.get(runId)?.status).toBe("completed");
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
    const toolText = JSON.stringify(
      session.provider.requests.at(-1)?.messages.findLast((message) => message.role === "tool"),
    );
    expect(toolText).toContain("user declined");
    expect(session.services.repositories.toolExecutions.listByRun(runId)[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "policy_denied",
    });
  });

  it("tells the model the approval expired, with an injected clock and no sleeping", async () => {
    const local = createRig({ vault: await vault() });
    const session = local.start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("It expired."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingApprovalOf(session, runId);

    local.clock.advance(11 * 60 * 1000);
    expect(session.useCases.sweepExpiredApprovals()).toBe(1);
    await session.waitForTerminal(runId);

    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("expired");
    const toolText = JSON.stringify(
      session.provider.requests.at(-1)?.messages.findLast((message) => message.role === "tool"),
    );
    expect(toolText).toContain("expired");
    expect(types(session, runId)).toContain("approval.decided");
  });
});

describe("restart while awaiting", () => {
  it("keeps the run waiting across a restart, then approve continues it exactly once", async () => {
    const fixture = await vault();
    const local = createRig({ vault: fixture });
    const first = local.start();
    first.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId, conversationId } = first.ask("save a note about Berlin");
    await waitPaused(first, runId);
    const approvalId = pendingApprovalOf(first, runId).id;
    first.close();

    // A real restart: a new composition over the same database file.
    const second = local.start();
    expect(second.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
    expect(second.services.repositories.approvals.get(approvalId)?.status).toBe("pending");
    expect(requireChat(second).activeRunId(conversationId)).toBe(runId);
    // The conversation is still busy: a paused run is not an orphan to self-heal.
    expect(() =>
      requireChat(second).sendMessage({ conversationId, text: "another message" }),
    ).toThrow();
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);

    second.provider.enqueue(textScript("Saved after the restart."));
    expect(second.useCases.decideApproval(approvalId, "approve", "user")).toEqual({
      outcome: "decided",
      status: "approved",
      resumed: true,
    });
    await second.waitForTerminal(runId);

    expect(second.services.repositories.runs.get(runId)?.status).toBe("completed");
    expect(readFileSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"), "utf8")).toContain(
      "Zwiebelkuchen",
    );
    expect(
      second.services.repositories.toolExecutions.listByRun(runId).map((row) => row.status),
    ).toEqual(["succeeded"]);
    // The request after the restart is rebuilt from storage: user text, the round, the result.
    const roles = second.provider.requests.at(-1)?.messages.map((message) => message.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool"]);
  });

  it("expired approvals are swept at startup and the run continues with 'expired'", async () => {
    const fixture = await vault();
    const local = createRig({ vault: fixture });
    const first = local.start();
    first.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId } = first.ask("save a note");
    await waitPaused(first, runId);
    first.close();
    local.clock.advance(61 * 60 * 1000);

    const second = local.start();
    second.provider.enqueue(textScript("It expired while the server was down."));
    expect(second.useCases.sweepExpiredApprovals()).toBe(1);
    await second.waitForTerminal(runId);

    expect(second.services.repositories.runs.get(runId)?.status).toBe("completed");
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });

  it("reconciliation: a run mid tool execution is interrupted and never replayed", () => {
    const local = createRig();
    const first = local.start();
    const conversationId = first.newConversation();
    const run = first.services.repositories.runs.create({
      id: "run_midexec",
      conversationId,
      providerId: "fake",
      modelId: null,
    });
    for (const next of [
      "context_building",
      "model_running",
      "tool_policy_check",
      "tool_running",
    ] as const) {
      first.services.repositories.runs.transition(run.id, {
        expected: first.services.repositories.runs.get(run.id)?.status ?? "received",
        next,
        reason: "request_sent",
      });
    }
    first.services.repositories.toolExecutions.begin({
      id: "exec_mid",
      runId: run.id,
      idempotencyKey: "run_midexec:1",
      toolId: "system.get_time",
      argumentsHash: "a".repeat(64),
      policy: { decision: "allow", reason: "low_risk_allowed" },
    });
    first.close();

    const second = local.start();
    expect(second.services.repositories.runs.get(run.id)?.status).toBe("interrupted");
    expect(second.services.repositories.toolExecutions.get("exec_mid")?.status).toBe("interrupted");
    expect(second.provider.requests).toHaveLength(0);
  });
});

describe("double and concurrent resume", () => {
  it("a second decide and a second resume execute nothing more", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approvalId = pendingApprovalOf(session, runId).id;

    const first = session.useCases.decideApproval(approvalId, "approve", "user");
    const second = session.useCases.decideApproval(approvalId, "approve", "user");
    await session.waitForTerminal(runId);

    expect(first.outcome).toBe("decided");
    expect(second).toEqual({ outcome: "stale" });
    expect(requireChat(session).resumeRun(runId)).toMatchObject({ outcome: "not_resumable" });
    expect(session.services.repositories.toolExecutions.listByRun(runId)).toHaveLength(1);
  });

  it("racing resumers (before, during and after the winner's run): exactly one wins and the note is created once", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approvalId = pendingApprovalOf(session, runId).id;
    // Decide without the use case so the resume trigger is called by hand.
    session.stack.service.decide(approvalId, "approve", "user");
    const chat = requireChat(session);

    // Same tick: both reach the compare-and-swap before either run step happens. Then a third
    // caller arrives while the winner's background run is in flight, and a fourth after it ended.
    const results = [chat.resumeRun(runId), chat.resumeRun(runId)];
    await Promise.resolve();
    results.push(chat.resumeRun(runId));
    await session.waitForTerminal(runId);
    results.push(chat.resumeRun(runId));

    expect(results.filter((result) => result.outcome === "resumed")).toHaveLength(1);
    expect(session.services.repositories.toolExecutions.listByRun(runId)).toHaveLength(1);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(true);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip 2.md"))).toBe(false);
  });
});

describe("cancel while awaiting", () => {
  it("cancels the paused run, revokes the approval and writes nothing", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId, conversationId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approvalId = pendingApprovalOf(session, runId).id;

    expect(requireChat(session).cancelRun(runId)).toEqual({ outcome: "cancel_requested" });

    expect(session.services.repositories.runs.get(runId)?.status).toBe("cancelled");
    expect(session.services.repositories.approvals.get(approvalId)?.status).toBe("revoked");
    expect(types(session, runId)).toEqual(
      expect.arrayContaining(["approval.decided", "run.cancelled"]),
    );
    expect(requireChat(session).activeRunId(conversationId)).toBeNull();
    // Approving after the cancel changes nothing and cannot resume.
    expect(session.useCases.decideApproval(approvalId, "approve", "user")).toEqual({
      outcome: "stale",
    });
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });
});

describe("hostile cases", () => {
  it("an approval for different arguments is refused and nothing is written", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingApprovalOf(session, runId);
    // The stored paused call is tampered with after the approval was requested.
    const row = session.db
      .prepare("SELECT id, content_json FROM messages WHERE content_json LIKE '%obsidian.create%'")
      .get() as { id: string; content_json: string };
    const tampered = row.content_json.replace("Berlin trip", "Evil trip");
    session.db.prepare("UPDATE messages SET content_json = ? WHERE id = ?").run(tampered, row.id);

    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);

    expect(existsSync(join(fixture.root, "Anton/Inbox/Evil trip.md"))).toBe(false);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
    // The approval did not match the tampered call, so it was never consumed and the finished run
    // left no usable approval behind (it is revoked, never reusable).
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("revoked");
  });

  it("an approval of another run cannot authorize this run's call", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const first = session.ask("save a note");
    await waitPaused(session, first.runId);
    const firstApproval = pendingApprovalOf(session, first.runId);
    session.provider.enqueue([...toolCall("call_2", "obsidian.create", CREATE_ARGS)]);
    const second = session.ask("save another note");
    await waitPaused(session, second.runId);

    const otherApproval = pendingApprovalOf(session, second.runId);
    expect(otherApproval.id).not.toBe(firstApproval.id);
    // Approve only the first run's approval: the second run must stay paused.
    session.provider.enqueue(textScript("first done"));
    session.useCases.decideApproval(firstApproval.id, "approve", "user");
    await session.waitForTerminal(first.runId);
    expect(session.services.repositories.runs.get(second.runId)?.status).toBe("awaiting_approval");
    expect(requireChat(session).resumeRun(second.runId)).toMatchObject({
      outcome: "not_resumable",
      reason: "still_pending",
    });
  });

  it("a run cancelled before the decision cannot be approved afterwards", async () => {
    const session = createRig({ vault: await vault() }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approvalId = pendingApprovalOf(session, runId).id;
    requireChat(session).cancelRun(runId);

    expect(session.useCases.decideApproval(approvalId, "approve", "user")).toEqual({
      outcome: "stale",
    });
    expect(session.useCases.decideApproval("apr_missing", "approve", "user")).toEqual({
      outcome: "not_found",
    });
  });

  it("the default install (no approval) cannot write a note or save a memory", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "memory.remember", REMEMBER_ARGS)]);
    const { runId } = session.ask("Remember that I prefer dark mode");
    await waitPaused(session, runId);
    // Paused and undecided: nothing was stored, and nothing is stored by waiting.
    expect(session.memory.list({}, {}).items).toEqual([]);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
    expect(session.services.repositories.toolExecutions.listByRun(runId)).toEqual([]);
  });
});
