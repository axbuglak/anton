import type { Permission } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import type {
  ApprovalConsumeOutcome,
  ApprovalGate,
  ApprovalLookup,
  ApprovalRequestResult,
  PendingApproval,
} from "./approval-gate.js";
import { isAwaitingApproval } from "./contracts.js";
import type { PolicyGate } from "./contracts.js";
import {
  APPROVAL_DECLINED_TEXT,
  APPROVAL_EXPIRED_TEXT,
  APPROVAL_NOT_AVAILABLE_TEXT,
} from "./rejection-texts.js";
import { callOf, createExecutorHarness, defineEchoTool } from "./testing/executor-harness.js";

// The executor with an approval gate (P5-03, ADR-0039): pause, the approved call, and the
// per-call permission rule. The gate is a hand-written fake: the real one is tested in the server.

const NEEDS_APPROVAL: PolicyGate = {
  evaluate: () => ({ decision: "require_approval", reason: "medium_risk_needs_approval" }),
};
const ALLOW: PolicyGate = {
  evaluate: () => ({ decision: "allow", reason: "medium_risk_allowed" }),
};
const FILES_WRITE: readonly Permission[] = ["files.write"];
const PENDING: PendingApproval = {
  approvalId: "apr_000001",
  toolId: "test.write",
  risk: "medium",
  summary: "Write (test.write, medium risk)",
  expiresAt: "2026-12-03T10:10:00.000Z",
};

interface FakeGate extends ApprovalGate {
  readonly requested: number;
  readonly consumed: number;
}

function fakeGate(
  options: {
    request?: ApprovalRequestResult;
    lookup?: ApprovalLookup | undefined;
    consume?: ApprovalConsumeOutcome;
  } = {},
): FakeGate {
  const counters = { requested: 0, consumed: 0 };
  return {
    get requested() {
      return counters.requested;
    },
    get consumed() {
      return counters.consumed;
    },
    request: () => {
      counters.requested += 1;
      return options.request ?? { kind: "pending", approval: PENDING };
    },
    lookup: () => options.lookup,
    consume: (_id, _call, execution) => {
      counters.consumed += 1;
      return options.consume ?? { kind: "consumed", executionId: execution.id };
    },
  };
}

const GRANTABLE = new Set<Permission>(FILES_WRITE);

function setup(gate: ApprovalGate | undefined, policy: PolicyGate = NEEDS_APPROVAL) {
  const onExecute = vi.fn();
  const harness = createExecutorHarness({
    tools: [
      defineEchoTool({ id: "test.write", risk: "medium", permissions: FILES_WRITE, onExecute }),
    ],
    policy,
    ...(gate === undefined ? {} : { approvals: gate }),
    executorOptions: { perCallGrantablePermissions: GRANTABLE },
  });
  return { harness, onExecute };
}

describe("pausing", () => {
  it("returns an awaiting-approval result and writes no execution row", async () => {
    const gate = fakeGate();
    const { harness, onExecute } = setup(gate);

    const result = await harness.executor.executeOrPause(callOf("test.write"), harness.scope());

    expect(isAwaitingApproval(result)).toBe(true);
    expect(result).toMatchObject({ awaitingApproval: PENDING, callOrdinal: 1 });
    expect(harness.repository.rows).toEqual([]);
    expect(onExecute).not.toHaveBeenCalled();
    expect(gate.requested).toBe(1);
  });

  it("plain execute stays a hard stop, even with a gate", async () => {
    const gate = fakeGate();
    const { harness, onExecute } = setup(gate);

    const result = await harness.executor.execute(callOf("test.write"), harness.scope());

    expect(result.message.content).toBe(APPROVAL_NOT_AVAILABLE_TEXT);
    expect(gate.requested).toBe(0);
    expect(onExecute).not.toHaveBeenCalled();
  });

  it("without a gate executeOrPause is a hard stop", async () => {
    const { harness } = setup(undefined);

    const result = await harness.executor.executeOrPause(callOf("test.write"), harness.scope());

    expect(isAwaitingApproval(result)).toBe(false);
    expect(harness.repository.rows[0]).toMatchObject({ status: "rejected" });
  });

  it("a call the gate refuses to approve is a hard stop", async () => {
    const { harness, onExecute } = setup(fakeGate({ request: { kind: "refused" } }));

    const result = await harness.executor.executeOrPause(callOf("test.write"), harness.scope());

    expect(isAwaitingApproval(result)).toBe(false);
    expect(onExecute).not.toHaveBeenCalled();
  });
});

describe("the per-call permission", () => {
  const WITHOUT_GRANT = { grantedPermissions: new Set<Permission>() };

  it("a policy allow does not turn a missing grant into a grant", async () => {
    const gate = fakeGate();
    const { harness, onExecute } = setup(gate, ALLOW);

    const result = await harness.executor.executeOrPause(
      callOf("test.write"),
      harness.scope(WITHOUT_GRANT),
    );

    expect(isAwaitingApproval(result)).toBe(false);
    expect(harness.repository.rows[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "permission_denied",
    });
    expect(gate.requested).toBe(0);
    expect(onExecute).not.toHaveBeenCalled();
  });

  it("a missing permission that is not per-call grantable is denied before policy", async () => {
    const harness = createExecutorHarness({
      tools: [defineEchoTool({ id: "test.mail", risk: "medium", permissions: ["email.send"] })],
      policy: NEEDS_APPROVAL,
      approvals: fakeGate(),
      executorOptions: { perCallGrantablePermissions: GRANTABLE },
    });

    await harness.executor.executeOrPause(callOf("test.mail"), harness.scope());

    expect(harness.repository.rows[0]).toMatchObject({ rejectionReason: "permission_denied" });
  });

  it("without a gate the per-call list is ignored: the tool stays permission_denied", async () => {
    const { harness } = setup(undefined, ALLOW);

    await harness.executor.executeOrPause(callOf("test.write"), harness.scope(WITHOUT_GRANT));

    expect(harness.repository.rows[0]).toMatchObject({ rejectionReason: "permission_denied" });
  });
});

describe("the resumed call", () => {
  const RESUMED = { resumedFromApproval: true, grantedPermissions: new Set<Permission>() };

  function approved(): ApprovalLookup {
    return { approval: PENDING, standing: "approved" };
  }

  it("runs once on an approved approval, consumed in place of begin", async () => {
    const gate = fakeGate({ lookup: approved() });
    const { harness, onExecute } = setup(gate);

    const result = await harness.executor.executeOrPause(
      callOf("test.write"),
      harness.scope(RESUMED),
    );

    expect(isAwaitingApproval(result)).toBe(false);
    expect(onExecute).toHaveBeenCalledOnce();
    expect(gate.consumed).toBe(1);
    expect(gate.requested).toBe(0);
    // The execution row is written by the gate's consume transaction (covered with SQLite in the
    // server integration tests), so the fake gate leaves none.
  });

  it("a first call that is not the resumed one never looks up an approval", async () => {
    const gate = fakeGate({ lookup: approved() });
    const { harness, onExecute } = setup(gate);

    await harness.executor.executeOrPause(callOf("test.write"), harness.scope());

    expect(onExecute).not.toHaveBeenCalled();
    expect(gate.consumed).toBe(0);
  });

  it.each([
    ["declined", APPROVAL_DECLINED_TEXT],
    ["expired", APPROVAL_EXPIRED_TEXT],
  ] as const)("tells the model the approval was %s and does not run", async (standing, text) => {
    const gate = fakeGate({ lookup: { approval: PENDING, standing } });
    const { harness, onExecute } = setup(gate);

    const result = await harness.executor.executeOrPause(
      callOf("test.write"),
      harness.scope(RESUMED),
    );

    expect(isAwaitingApproval(result)).toBe(false);
    if (isAwaitingApproval(result)) return;
    expect(result.message).toMatchObject({ content: text, isError: true });
    expect(onExecute).not.toHaveBeenCalled();
    expect(gate.consumed).toBe(0);
  });

  it.each(["pending", "invalid"] as const)(
    "an approval that is %s never runs the call",
    async (standing) => {
      const gate = fakeGate({ lookup: { approval: PENDING, standing } });
      const { harness, onExecute } = setup(gate);

      await harness.executor.executeOrPause(callOf("test.write"), harness.scope(RESUMED));

      expect(onExecute).not.toHaveBeenCalled();
      expect(harness.repository.rows[0]).toMatchObject({ status: "rejected" });
    },
  );

  it("no approval found: denied, never run", async () => {
    const { harness, onExecute } = setup(fakeGate({ lookup: undefined }));

    await harness.executor.executeOrPause(callOf("test.write"), harness.scope(RESUMED));

    expect(onExecute).not.toHaveBeenCalled();
    expect(harness.repository.rows[0]).toMatchObject({ status: "rejected" });
  });

  it("a consume that is refused records a rejection and does not run", async () => {
    const gate = fakeGate({
      lookup: approved(),
      consume: { kind: "refused", standing: "invalid" },
    });
    const { harness, onExecute } = setup(gate);

    await harness.executor.executeOrPause(callOf("test.write"), harness.scope(RESUMED));

    expect(onExecute).not.toHaveBeenCalled();
    expect(harness.repository.rows[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "policy_denied",
    });
  });

  it("a duplicate key is answered as duplicate_call and never retried", async () => {
    const gate = fakeGate({ lookup: approved(), consume: { kind: "duplicate" } });
    const { harness, onExecute } = setup(gate);

    const result = await harness.executor.executeOrPause(
      callOf("test.write"),
      harness.scope(RESUMED),
    );

    expect(isAwaitingApproval(result)).toBe(false);
    expect(onExecute).not.toHaveBeenCalled();
    expect(gate.consumed).toBe(1);
  });

  it("a gate that throws on consume fails closed with a pipeline error", async () => {
    const gate: ApprovalGate = {
      ...fakeGate({ lookup: approved() }),
      consume: () => {
        throw new Error("disk full: SECRET-row-content");
      },
    };
    const { harness, onExecute } = setup(gate);

    await expect(
      harness.executor.executeOrPause(callOf("test.write"), harness.scope(RESUMED)),
    ).rejects.toMatchObject({ code: "intent_not_recorded" });
    expect(onExecute).not.toHaveBeenCalled();
  });

  it("the policy is re-evaluated on resume: a policy that now denies stops the call", async () => {
    const deny: PolicyGate = { evaluate: () => ({ decision: "deny", reason: "override_denied" }) };
    const gate = fakeGate({ lookup: approved() });
    const { harness, onExecute } = setup(gate, deny);

    await harness.executor.executeOrPause(callOf("test.write"), harness.scope(RESUMED));

    expect(onExecute).not.toHaveBeenCalled();
    expect(gate.consumed).toBe(0);
  });
});
