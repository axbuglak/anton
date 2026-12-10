import {
  CorruptRowError,
  MAX_APPROVAL_TTL_MS,
  RepositoryError,
  createInMemoryChatRepositories,
  type ChatRepositories,
  type Clock,
  type IdGenerator,
  type IdPrefix,
  type JsonValue,
  type Permission,
  type RunStatus,
} from "@anton/domain";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ApprovalServiceError,
  createApprovalService,
  type ApprovalCall,
  type ApprovalService,
  type ApprovalToolFacts,
} from "./approval-service.js";

const START_MS = Date.parse("2026-01-01T00:00:00.000Z");
const TEN_MINUTES_MS = 600_000;
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz0123456789";

function createClock(): Clock & { advance(ms: number): void } {
  let current = START_MS;
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
  };
}

function createIds(): IdGenerator {
  const counters = new Map<IdPrefix, number>();
  return {
    next(prefix) {
      const next = (counters.get(prefix) ?? 0) + 1;
      counters.set(prefix, next);
      return `${prefix}_${String(next).padStart(6, "0")}`;
    },
  };
}

interface Harness {
  readonly service: ApprovalService;
  readonly repos: ChatRepositories;
  readonly clock: ReturnType<typeof createClock>;
  readonly tool: { current: ApprovalToolFacts | undefined };
  readonly call: ApprovalCall;
}

const BASE_TOOL: ApprovalToolFacts = {
  id: "notes.create",
  name: "Create note",
  risk: "medium",
  enabled: true,
  permissions: ["files.write"],
};

/** Moves a run along legal edges, like the loop does (ADR-0039). */
function moveRun(repos: ChatRepositories, runId: string, path: readonly RunStatus[]): void {
  let expected = repos.runs.get(runId)?.status ?? "received";
  for (const next of path) {
    repos.runs.transition(runId, { expected, next, reason: "request_sent" });
    expected = next;
  }
}

const PAUSED_PATH: readonly RunStatus[] = [
  "context_building",
  "model_running",
  "tool_policy_check",
  "awaiting_approval",
];

function setup(options: { ttlMs?: number } = {}): Harness {
  const clock = createClock();
  const ids = createIds();
  const repos = createInMemoryChatRepositories({ clock, ids });
  const conversation = repos.conversations.create({});
  const run = repos.runs.create({
    id: "run_000001",
    conversationId: conversation.id,
    providerId: "fake",
    modelId: null,
  });
  // Paused for approval: the only status a decision is accepted in (ADR-0039).
  moveRun(repos, run.id, PAUSED_PATH);
  const tool: Harness["tool"] = { current: BASE_TOOL };
  const service = createApprovalService({
    approvals: repos.approvals,
    tools: { get: (id) => (tool.current?.id === id ? tool.current : undefined) },
    ids,
    clock,
    redact: (text) => text.replaceAll(SECRET, "[REDACTED]"),
    summaries: [
      {
        toolId: "notes.create",
        fields: [
          { kind: "short_text", argument: "folder", label: "Folder" },
          { kind: "length", argument: "body", label: "Body" },
        ],
      },
    ],
    ...options,
  });
  return {
    service,
    repos,
    clock,
    tool,
    call: { runId: run.id, toolId: "notes.create", input: { folder: "Anton/Inbox", body: "hi" } },
  };
}

function approvedId(harness: Harness): string {
  const approval = harness.service.request(harness.call);
  harness.service.decide(approval.id, "approve", "user");
  // Resume: the run leaves the pause before the approval can be consumed.
  moveRun(harness.repos, harness.call.runId, ["tool_running"]);
  return approval.id;
}

describe("ApprovalService.request", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = setup();
  });

  it("creates a pending approval bound to the exact call, with a server summary", () => {
    const approval = harness.service.request(harness.call);

    expect(approval).toMatchObject({
      id: "apr_000001",
      runId: harness.call.runId,
      toolId: "notes.create",
      toolPermissions: ["files.write"],
      status: "pending",
      summary: 'Create note (notes.create, medium risk); Folder: "Anton/Inbox"; Body: 2 characters',
      expiresAt: new Date(START_MS + TEN_MINUTES_MS).toISOString(),
    });
    expect(approval.argumentsHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns the open approval for the same call instead of creating another", () => {
    const first = harness.service.request(harness.call);
    const again = harness.service.request({
      ...harness.call,
      input: { body: "hi", folder: "Anton/Inbox" },
    });

    expect(again.id).toBe(first.id);
    expect(harness.repos.approvals.listByRun(harness.call.runId)).toHaveLength(1);
  });

  it("creates a new approval when the earlier one has expired", () => {
    const first = harness.service.request(harness.call);
    harness.clock.advance(TEN_MINUTES_MS + 1);

    const second = harness.service.request(harness.call);

    expect(second.id).not.toBe(first.id);
    expect(harness.repos.approvals.get(first.id)?.status).toBe("expired");
  });

  it("makes different arguments a different approval", () => {
    const first = harness.service.request(harness.call);
    const second = harness.service.request({
      ...harness.call,
      input: { folder: "Other", body: "hi" },
    });
    expect(second.id).not.toBe(first.id);
    expect(second.argumentsHash).not.toBe(first.argumentsHash);
  });

  it("refuses an unknown tool and input that is not plain JSON, with fixed text", () => {
    expect(() => harness.service.request({ ...harness.call, toolId: "nope.tool" })).toThrow(
      ApprovalServiceError,
    );
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    const error = (() => {
      try {
        harness.service.request({ ...harness.call, input: cycle as JsonValue });
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toMatchObject({
      code: "invalid_input",
      message: "The tool arguments cannot be approved.",
    });
    expect(harness.repos.approvals.listByRun(harness.call.runId)).toEqual([]);
  });

  it("stores no argument text beyond the declared summary fields", () => {
    const approval = harness.service.request({
      ...harness.call,
      input: { folder: "Anton", body: `secret note ${SECRET}`, hidden: SECRET },
    });
    expect(JSON.stringify(approval)).not.toContain(SECRET);
    expect(JSON.stringify(approval)).not.toContain("secret note");
  });

  it("rejects an invalid lifetime at construction", () => {
    for (const ttlMs of [0, 999, MAX_APPROVAL_TTL_MS + 1, 1.5, Number.NaN]) {
      expect(() => setup({ ttlMs })).toThrow(ApprovalServiceError);
    }
    expect(() => setup({ ttlMs: MAX_APPROVAL_TTL_MS })).not.toThrow();
  });
});

describe("ApprovalService.decide, revoke, expireDue", () => {
  it("decides once and reports a second decision as stale", () => {
    const harness = setup();
    const approval = harness.service.request(harness.call);

    expect(harness.service.decide(approval.id, "approve", "user")).toMatchObject({
      outcome: "decided",
      approval: { status: "approved", decidedBy: "user" },
    });
    expect(harness.service.decide(approval.id, "reject", "user")).toEqual({
      outcome: "stale",
      actualStatus: "approved",
    });
  });

  it("refuses an actor or decision outside the closed lists", () => {
    const harness = setup();
    const approval = harness.service.request(harness.call);
    expect(() => harness.service.decide(approval.id, "approve", "model" as never)).toThrow(
      RepositoryError,
    );
    expect(() => harness.service.decide(approval.id, "always" as never, "user")).toThrow(
      RepositoryError,
    );
    expect(harness.repos.approvals.get(approval.id)?.status).toBe("pending");
  });

  it("will not decide an expired approval", () => {
    const harness = setup();
    const approval = harness.service.request(harness.call);
    harness.clock.advance(TEN_MINUTES_MS);
    expect(harness.service.decide(approval.id, "approve", "user").outcome).toBe("stale");
  });

  it("revokes and expires", () => {
    const harness = setup();
    const approval = harness.service.request(harness.call);
    expect(harness.service.revoke(approval.id).outcome).toBe("decided");
    expect(harness.service.revoke(approval.id).outcome).toBe("stale");

    const other = harness.service.request({ ...harness.call, input: { folder: "B", body: "x" } });
    harness.clock.advance(TEN_MINUTES_MS);
    expect(harness.service.expireDue()).toHaveLength(1);
    expect(harness.repos.approvals.get(other.id)?.status).toBe("expired");
  });
});

describe("ApprovalService.verifyForExecution (spec 9.5)", () => {
  it("accepts the exact approved call, whatever the key order of the arguments", () => {
    const harness = setup();
    const id = approvedId(harness);

    const result = harness.service.verifyForExecution(id, "notes.create", {
      body: "hi",
      folder: "Anton/Inbox",
    });

    expect(result).toMatchObject({ ok: true });
  });

  const REFUSALS: readonly [string, (harness: Harness, id: string) => unknown, string][] = [
    [
      "changed argument",
      (h, id) =>
        h.service.verifyForExecution(id, "notes.create", { folder: "Anton/Inbox", body: "HI" }),
      "arguments_mismatch",
    ],
    [
      "added argument",
      (h, id) =>
        h.service.verifyForExecution(id, "notes.create", {
          folder: "Anton/Inbox",
          body: "hi",
          x: 1,
        }),
      "arguments_mismatch",
    ],
    [
      "changed tool id",
      (h, id) => h.service.verifyForExecution(id, "notes.other", h.call.input),
      "tool_mismatch",
    ],
    [
      "junk input",
      (h, id) => h.service.verifyForExecution(id, "notes.create", undefined as never),
      "invalid_input",
    ],
    [
      "a cycle",
      (h, id) => {
        const cycle: { self?: unknown } = {};
        cycle.self = cycle;
        return h.service.verifyForExecution(id, "notes.create", cycle as JsonValue);
      },
      "invalid_input",
    ],
    [
      "a bad tool id",
      (h, id) => h.service.verifyForExecution(id, "BAD ID", h.call.input),
      "invalid_input",
    ],
    [
      "an unknown approval",
      (h) => h.service.verifyForExecution("apr_missing", "notes.create", h.call.input),
      "not_found",
    ],
    [
      "a malformed approval id",
      (h) => h.service.verifyForExecution("x", "notes.create", h.call.input),
      "not_found",
    ],
  ];

  it.each(REFUSALS)("refuses a %s", (_name, act, reason) => {
    const harness = setup();
    const id = approvedId(harness);
    expect(act(harness, id)).toEqual({ ok: false, reason });
  });

  it("refuses a pending approval", () => {
    const harness = setup();
    const approval = harness.service.request(harness.call);
    expect(
      harness.service.verifyForExecution(approval.id, "notes.create", harness.call.input),
    ).toEqual({
      ok: false,
      reason: "pending",
    });
  });

  it("refuses a rejected and a revoked approval", () => {
    const harness = setup();
    const rejected = harness.service.request(harness.call);
    harness.service.decide(rejected.id, "reject", "user");
    expect(
      harness.service.verifyForExecution(rejected.id, "notes.create", harness.call.input),
    ).toEqual({
      ok: false,
      reason: "rejected",
    });

    const id = approvedId(harness);
    harness.service.revoke(id);
    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  it("refuses an expired approval at verify time even if expireDue never ran, and marks it", () => {
    const harness = setup();
    const id = approvedId(harness);
    harness.clock.advance(TEN_MINUTES_MS);

    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(harness.repos.approvals.get(id)?.status).toBe("expired");
  });

  it("refuses when the tool was disabled, removed, or its permissions changed", () => {
    const harness = setup();
    const id = approvedId(harness);

    harness.tool.current = { ...BASE_TOOL, enabled: false };
    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input)).toEqual({
      ok: false,
      reason: "tool_disabled",
    });

    harness.tool.current = undefined;
    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input)).toEqual({
      ok: false,
      reason: "tool_unknown",
    });

    for (const permissions of [
      [],
      ["files.write", "memory.write"],
      ["files.read"],
    ] as Permission[][]) {
      harness.tool.current = { ...BASE_TOOL, permissions };
      expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input)).toEqual({
        ok: false,
        reason: "permissions_changed",
      });
    }
    // And it is usable again once nothing differs: refusal did not burn the approval.
    harness.tool.current = BASE_TOOL;
    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input).ok).toBe(
      true,
    );
  });

  it("does not consume: verification is repeatable until consumeForExecution runs", () => {
    const harness = setup();
    const id = approvedId(harness);
    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input).ok).toBe(
      true,
    );
    expect(harness.service.verifyForExecution(id, "notes.create", harness.call.input).ok).toBe(
      true,
    );
    expect(harness.repos.approvals.get(id)?.status).toBe("approved");
  });
});

describe("ApprovalService.consumeForExecution", () => {
  const EXECUTION = { id: "exec_000001", idempotencyKey: "run_000001:1" } as const;

  it("consumes once and starts the execution with the recomputed hash", () => {
    const harness = setup();
    const id = approvedId(harness);

    const result = harness.service.consumeForExecution(id, harness.call, EXECUTION);

    expect(result).toMatchObject({
      outcome: "consumed",
      approval: { status: "consumed", toolExecutionId: "exec_000001" },
      execution: { status: "running", toolId: "notes.create" },
    });
    if (result.outcome === "consumed") {
      expect(result.execution.argumentsHash).toBe(result.approval.argumentsHash);
    }
  });

  it("refuses a replay of a consumed approval", () => {
    const harness = setup();
    const id = approvedId(harness);
    harness.service.consumeForExecution(id, harness.call, EXECUTION);

    expect(
      harness.service.consumeForExecution(id, harness.call, {
        id: "exec_000002",
        idempotencyKey: "run_000001:2",
      }),
    ).toEqual({ outcome: "refused", reason: "consumed" });
    expect(harness.repos.toolExecutions.listByRun(harness.call.runId)).toHaveLength(1);
  });

  it("refuses modified arguments and starts nothing", () => {
    const harness = setup();
    const id = approvedId(harness);

    expect(
      harness.service.consumeForExecution(
        id,
        { ...harness.call, input: { folder: "Elsewhere", body: "hi" } },
        EXECUTION,
      ),
    ).toEqual({ outcome: "refused", reason: "arguments_mismatch" });
    expect(harness.repos.toolExecutions.listByRun(harness.call.runId)).toEqual([]);
  });

  it("refuses an approval from another run", () => {
    const harness = setup();
    const id = approvedId(harness);
    const conversation = harness.repos.conversations.create({});
    const otherRun = harness.repos.runs.create({
      id: "run_000002",
      conversationId: conversation.id,
      providerId: "fake",
      modelId: null,
    });
    moveRun(harness.repos, otherRun.id, [...PAUSED_PATH, "tool_running"]);

    expect(
      harness.service.consumeForExecution(
        id,
        { ...harness.call, runId: otherRun.id },
        {
          id: "exec_000009",
          idempotencyKey: "run_000002:1",
        },
      ),
    ).toEqual({ outcome: "refused", reason: "run_mismatch" });
  });

  it("propagates a repository fault and leaves the approval usable", () => {
    const harness = setup();
    const id = approvedId(harness);
    harness.repos.toolExecutions.begin({
      id: "exec_000050",
      runId: harness.call.runId,
      idempotencyKey: EXECUTION.idempotencyKey,
      toolId: "notes.create",
      argumentsHash: "f".repeat(64),
    });

    expect(() => harness.service.consumeForExecution(id, harness.call, EXECUTION)).toThrow(
      RepositoryError,
    );
    expect(harness.repos.approvals.get(id)?.status).toBe("approved");
  });
});

describe("ApprovalService review hardening", () => {
  it("returns not_found as a value for an unknown, well-formed id (decide and revoke)", () => {
    const harness = setup();
    expect(harness.service.decide("apr_missing", "approve", "user")).toEqual({
      outcome: "not_found",
    });
    expect(harness.service.revoke("apr_missing")).toEqual({ outcome: "not_found" });
  });

  it("reports a corrupt stored row as record_unreadable, never as not_found or ok", () => {
    const harness = setup();
    const id = approvedId(harness);
    const broken = {
      ...harness.repos.approvals,
      get: () => {
        throw new CorruptRowError(id, "summary");
      },
    };
    const service = createApprovalService({
      approvals: broken,
      tools: { get: () => BASE_TOOL },
      ids: createIds(),
      clock: harness.clock,
      redact: (text) => text,
    });

    expect(service.verifyForExecution(id, "notes.create", harness.call.input)).toEqual({
      ok: false,
      reason: "record_unreadable",
    });
  });

  it("lets an unexpected fault propagate instead of reading it as a refusal", () => {
    const harness = setup();
    const id = approvedId(harness);
    const failing = {
      ...harness.repos.approvals,
      get: () => {
        throw new TypeError("disk on fire");
      },
    };
    const service = createApprovalService({
      approvals: failing,
      tools: { get: () => BASE_TOOL },
      ids: createIds(),
      clock: harness.clock,
      redact: (text) => text,
    });

    expect(() => service.verifyForExecution(id, "notes.create", harness.call.input)).toThrow(
      TypeError,
    );
  });

  it("reports the real status when a consume finds a revoked approval", () => {
    const harness = setup();
    const id = approvedId(harness);
    // Verification passes, then the approval is revoked before the consume reaches the repository.
    const racing = {
      ...harness.repos.approvals,
      consumeAndBeginExecution: (
        input: Parameters<typeof harness.repos.approvals.consumeAndBeginExecution>[0],
      ) => {
        harness.repos.approvals.revoke(id);
        return harness.repos.approvals.consumeAndBeginExecution(input);
      },
    };
    const service = createApprovalService({
      approvals: racing,
      tools: { get: () => BASE_TOOL },
      ids: createIds(),
      clock: harness.clock,
      redact: (text) => text,
    });

    expect(
      service.consumeForExecution(id, harness.call, {
        id: "exec_000001",
        idempotencyKey: "run_000001:1",
      }),
    ).toEqual({ outcome: "refused", reason: "revoked" });
  });

  it("refuses to consume once the run has ended", () => {
    const harness = setup();
    const id = approvedId(harness);
    harness.repos.runs.transition(harness.call.runId, {
      expected: "tool_running",
      next: "cancelled",
      reason: "user_cancel",
    });

    expect(
      harness.service.consumeForExecution(id, harness.call, {
        id: "exec_000001",
        idempotencyKey: "run_000001:1",
      }),
    ).toEqual({ outcome: "refused", reason: "run_not_active" });
  });
});
