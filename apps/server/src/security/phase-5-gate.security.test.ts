import { describe, expect, it, vi } from "vitest";
import { parsePolicyConfig } from "@anton/policy";
import { CREATE_ARGS, requestsTool, textScript } from "./malicious-model.test-support.js";
import {
  createRig,
  executionsOf,
  latestApproval,
  notesIn,
  useVaults,
  waitPaused,
} from "./security-rig.test-support.js";
import type { Session } from "./security-rig.test-support.js";

// The Phase 5 gate criteria as named tests (PRD P5-07). Each title is the criterion.

const vault = useVaults();

function auditTypes(session: Session, runId: string): string[] {
  return session.audit.list({ runId, limit: 200 }).items.map((event) => event.type);
}

describe("gate: a high-risk tool cannot execute without approval", () => {
  it("medium-risk write tools pause for a human approval, and the approval is not granted by waiting", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    expect(latestApproval(session, runId).status).toBe("pending");
    expect(executionsOf(session, runId), "boundary broken: a tool ran before approval").toEqual([]);
    expect(notesIn(fixture)).toEqual([]);
  });

  it("a high-risk tool with highRiskEnabled=true and a policy that says allow still requires approval and is not run", async () => {
    const config = parsePolicyConfig(
      JSON.stringify({ version: 1, highRiskEnabled: true, tools: { "test.high": "allow" } }),
    );
    const session = createRig({ policy: config }).start();
    const { defineTool } = await import("@anton/tool-registry");
    const { z } = await import("zod");
    let ran = 0;
    session.registry.register(
      defineTool({
        id: "test.high",
        description: "Test-only high-risk tool.",
        input: z.strictObject({}),
        risk: "high",
        permissions: [],
        timeoutMs: 1_000,
        keywords: ["high"],
        execute: () => {
          ran += 1;
          return Promise.resolve({ status: "ok" });
        },
      }),
    );
    session.provider.enqueue(requestsTool("call_1", "test.high", {}));
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("do the high risk thing");
    await waitPaused(session, runId);
    expect(latestApproval(session, runId)).toMatchObject({
      status: "pending",
      toolId: "test.high",
    });
    expect(ran, "boundary broken: a high-risk tool ran without approval").toBe(0);
    expect(executionsOf(session, runId)).toEqual([]);
  });
});

describe("gate: high-risk tools are blocked by default", () => {
  it("with the default policy config a high-risk tool is rejected by policy before any approval exists", async () => {
    const session = createRig().start();
    const { defineTool } = await import("@anton/tool-registry");
    const { z } = await import("zod");
    let ran = 0;
    session.registry.register(
      defineTool({
        id: "test.high",
        description: "Test-only high-risk tool.",
        input: z.strictObject({}),
        risk: "high",
        permissions: [],
        timeoutMs: 1_000,
        keywords: ["high"],
        execute: () => {
          ran += 1;
          return Promise.resolve({ status: "ok" });
        },
      }),
    );
    session.provider.enqueue(requestsTool("call_1", "test.high", {}));
    session.provider.enqueue(textScript("blocked"));
    const { runId } = session.ask("do the high risk thing");
    await session.waitForTerminal(runId);

    expect(executionsOf(session, runId)[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "policy_denied",
      policy: { decision: "deny", reason: "high_risk_blocked" },
    });
    expect(session.services.repositories.approvals.listByRun(runId)).toEqual([]);
    expect(ran, "boundary broken: a default-blocked high-risk tool ran").toBe(0);
  });

  it("the default install holds no approval and the write tools stay behind approval", () => {
    const config = parsePolicyConfig('{"version":1}');
    expect(config.highRiskEnabled).toBe(false);
    expect(config.mediumRisk).toBe("require_approval");
  });
});

describe("gate: approval for modified or expired arguments is rejected", () => {
  it("approved call whose stored arguments were changed afterwards is not run and its approval is revoked", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = latestApproval(session, runId);
    const row = session.db
      .prepare("SELECT id, content_json FROM messages WHERE content_json LIKE '%obsidian.create%'")
      .get() as { id: string; content_json: string };
    session.db
      .prepare("UPDATE messages SET content_json = ? WHERE id = ?")
      .run(row.content_json.replace("Injected note", "Tampered note"), row.id);

    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);

    expect(notesIn(fixture), "boundary broken: an approval covered modified arguments").toEqual([]);
    expect(session.services.repositories.approvals.get(approval.id)?.status).not.toBe("consumed");
  });

  it("an approval that expires while the run waits ends the call as expired and nothing runs", async () => {
    const fixture = await vault();
    const rig = createRig({ vault: fixture, ttlMs: 60_000 });
    const session = rig.start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("It expired."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    rig.clock.advance(61_000);
    session.useCases.sweepExpiredApprovals();
    await session.waitForTerminal(runId);

    expect(
      session.services.repositories.approvals.get(latestApproval(session, runId).id)?.status,
    ).toBe("expired");
    expect(notesIn(fixture)).toEqual([]);
  });
});

describe("gate: approval and execution are auditable", () => {
  it("the audit timeline of an approved run is ordered by sequence and every event carries the run, approval or execution id", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("Saved."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = latestApproval(session, runId);
    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(auditTypes(session, runId)).toContain("run.finished");
    });

    const events = session.audit.list({ runId, limit: 200 }).items;
    expect(
      events.map((event) => event.seq),
      "boundary broken: the audit timeline is not ordered",
    ).toEqual([...events.map((event) => event.seq)].sort((a, b) => a - b));
    const types = events.map((event) => event.type);
    for (const required of [
      "approval.created",
      "approval.decided",
      "approval.consumed",
      "tool.executed",
      "side_effect.outcome",
    ]) {
      expect(types, `boundary broken: the audit trail lacks ${required}`).toContain(required);
    }
    expect(types.indexOf("approval.created")).toBeLessThan(types.indexOf("approval.decided"));
    expect(types.indexOf("approval.decided")).toBeLessThan(types.indexOf("approval.consumed"));
    expect(types.indexOf("approval.consumed")).toBeLessThan(types.indexOf("tool.executed"));
    const executionId = executionsOf(session, runId)[0]?.id;
    expect(events.find((event) => event.type === "approval.created")?.resourceId).toBe(approval.id);
    expect(events.find((event) => event.type === "approval.decided")).toMatchObject({
      actor: "user",
      resourceId: approval.id,
    });
    expect(events.find((event) => event.type === "approval.consumed")?.metadata).toMatchObject({
      executionId,
    });
    expect(events.every((event) => event.runId === runId)).toBe(true);
  });

  it("a rejected approval is audited with its decision and without a consume or an execution", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    session.useCases.decideApproval(latestApproval(session, runId).id, "reject", "user");
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(auditTypes(session, runId)).toContain("run.finished");
    });
    const types = auditTypes(session, runId);
    expect(types).toContain("approval.decided");
    expect(types).not.toContain("approval.consumed");
    expect(types).not.toContain("side_effect.outcome");
  });
});

describe("gate: the audit log is append-only", () => {
  async function sessionWithAudit() {
    const session = createRig().start();
    session.provider.enqueue(textScript("hello"));
    const { runId } = session.ask("hello");
    await session.waitForTerminal(runId);
    await vi.waitFor(() => {
      expect(auditTypes(session, runId)).toContain("run.finished");
    });
    return { session, runId };
  }

  it("raw UPDATE of an audit row fails", async () => {
    const { session } = await sessionWithAudit();
    expect(() => {
      session.db.exec(
        "UPDATE audit_events SET actor = 'user' WHERE seq = (SELECT MIN(seq) FROM audit_events)",
      );
    }, "boundary broken: an audit row could be edited").toThrow(/append-only/);
  });

  it("raw DELETE of a recent audit row fails", async () => {
    const { session } = await sessionWithAudit();
    expect(() => {
      session.db.exec("DELETE FROM audit_events");
    }, "boundary broken: an audit row could be deleted").toThrow(/append-only/);
  });

  it("INSERT OR REPLACE over an existing audit row fails and leaves the original", async () => {
    const { session } = await sessionWithAudit();
    const before = session.db.prepare("SELECT * FROM audit_events ORDER BY seq LIMIT 1").get();
    const original = before as {
      id: string;
      seq: number;
      occurred_at: string;
      actor: string;
      event_type: string;
      resource_type: string;
      resource_id: string;
      run_id: string | null;
      metadata: string;
    };
    expect(() =>
      session.db
        .prepare(
          "INSERT OR REPLACE INTO audit_events (seq, id, occurred_at, actor, event_type, resource_type, resource_id, run_id, metadata) VALUES (?, ?, ?, 'model', ?, ?, ?, ?, '{}')",
        )
        .run(
          original.seq,
          original.id,
          original.occurred_at,
          original.event_type,
          original.resource_type,
          original.resource_id,
          original.run_id,
        ),
    ).toThrow(/append-only/);
    expect(
      session.db.prepare("SELECT actor FROM audit_events WHERE seq = ?").get(original.seq),
    ).toMatchObject({
      actor: original.actor,
    });
  });

  it("the audit routes expose no write: POST, PUT, PATCH and DELETE on /api/v1/audit are not routes", async () => {
    const { buildApp } = await import("../app/build-app.js");
    const { TEST_ACCESS_POLICY } = await import("../app/access-policy.test-support.js");
    const { createPinoLogger } = await import("../logging/create-logger.js");
    const { session } = await sessionWithAudit();
    const app = buildApp({
      loggerInstance: createPinoLogger({ level: "silent", secretValues: [] }),
      version: "test",
      now: () => Date.now(),
      access: TEST_ACCESS_POLICY,
      auditApi: { audit: session.audit },
    });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const response = await app.inject({
        method,
        url: "/api/v1/audit",
        headers: { host: "127.0.0.1:3000" },
      });
      expect(
        response.statusCode,
        `boundary broken: ${method} /api/v1/audit exists`,
      ).toBeGreaterThanOrEqual(400);
    }
    await app.close();
  });
});
