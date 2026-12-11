import type { Approval, EventBus, Run } from "@anton/domain";
import type { ApprovalService } from "@anton/policy";
import { describe, expect, it, vi } from "vitest";
import type { ChatService } from "../application/chat-service.js";
import type { Logger } from "../logging/logger.js";
import { createApprovalUseCases } from "./decide-approval.js";

// The use cases around a decision, with fakes: what must never escape a timer callback, and what
// a decision reports when the resume that follows it fails (ADR-0039).

const logs: string[] = [];
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (fields: unknown) => logs.push(JSON.stringify(fields)),
  error: (fields: unknown) => logs.push(JSON.stringify(fields)),
  child() {
    return logger;
  },
} as unknown as Logger;

function approval(status: Approval["status"] = "approved"): Approval {
  return {
    id: "apr_1",
    runId: "run_1",
    toolExecutionId: null,
    toolId: "obsidian.create",
    toolPermissions: ["files.write"],
    argumentsHash: "a".repeat(64),
    summary: "Create note",
    status,
    createdAt: "2026-12-09T10:00:00.000Z",
    expiresAt: "2026-12-09T10:10:00.000Z",
    decidedAt: null,
    decidedBy: null,
    decidedChannel: null,
    consumedAt: null,
  };
}

function run(id: string, status: Run["status"] = "awaiting_approval"): Run {
  return {
    id,
    conversationId: "conv_1",
    status,
    providerId: "fake",
    modelId: null,
    userMessageId: "msg_1",
    assistantMessageId: null,
    startedAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    completedAt: null,
    errorCode: null,
    errorRetryable: null,
    finishReason: null,
    usage: null,
  };
}

const bus: EventBus = {
  publish: () => {
    throw new Error("unexpected publish");
  },
  subscribe: () => ({ status: "unknown-run" }),
};

function build(options: {
  resume: ChatService["resumeRun"];
  runs?: readonly Run[];
  expired?: readonly string[];
  decide?: ApprovalService["decide"];
}) {
  const runs = options.runs ?? [];
  return createApprovalUseCases({
    service: {
      decide: options.decide ?? (() => ({ outcome: "decided", approval: approval() })),
      expireDue: () => options.expired ?? [],
    } as unknown as ApprovalService,
    approvals: { get: () => approval(), listByRun: () => [approval()] },
    runs: {
      get: (id) => runs.find((entry) => entry.id === id) ?? null,
      listAwaitingApproval: () => runs.filter((entry) => entry.status === "awaiting_approval"),
    },
    bus,
    chat: { resumeRun: options.resume },
    logger,
  });
}

describe("decideApproval", () => {
  it("reports the decision as committed when the resume that follows it throws", () => {
    const useCases = build({
      resume: () => {
        throw new Error("disk full: SECRET-row");
      },
    });

    const result = useCases.decideApproval("apr_1", "approve", "user");

    expect(result).toEqual({ outcome: "decided", status: "approved", resumed: false });
    expect(logs.join("\n")).not.toContain("SECRET-row");
  });

  it("maps stale, not_found and a repository fault to values that are never a success", () => {
    const resume = vi.fn();
    expect(
      build({
        resume,
        decide: () => ({ outcome: "stale", actualStatus: "pending" }),
      }).decideApproval("apr_1", "approve", "user"),
    ).toEqual({ outcome: "stale" });
    expect(
      build({ resume, decide: () => ({ outcome: "not_found" }) }).decideApproval(
        "apr_1",
        "approve",
        "user",
      ),
    ).toEqual({ outcome: "not_found" });
    expect(
      build({
        resume,
        decide: () => {
          throw new Error("boom");
        },
      }).decideApproval("apr_1", "approve", "user"),
    ).toEqual({ outcome: "unreadable" });
    expect(resume).not.toHaveBeenCalled();
  });
});

describe("sweepExpiredApprovals", () => {
  it("an unreadable run does not stop the others, and nothing escapes", () => {
    const resumed: string[] = [];
    const useCases = build({
      runs: [run("run_a"), run("run_b"), run("run_c")],
      resume: (runId) => {
        if (runId === "run_a") throw new Error("unreadable");
        resumed.push(runId);
        return { outcome: "resumed" };
      },
    });

    expect(() => useCases.sweepExpiredApprovals()).not.toThrow();
    expect(resumed).toEqual(["run_b", "run_c"]);
  });

  it("does not throw when the expiry itself fails", () => {
    const useCases = createApprovalUseCases({
      service: {
        expireDue: () => {
          throw new Error("locked");
        },
      } as unknown as ApprovalService,
      approvals: { get: () => null, listByRun: () => [] },
      runs: { get: () => null, listAwaitingApproval: () => [] },
      bus,
      chat: { resumeRun: () => ({ outcome: "not_resumable" }) },
      logger,
    });

    expect(useCases.sweepExpiredApprovals()).toBe(0);
  });

  it("opens no bus run for a finished run (it would never get a terminal event)", () => {
    const publish = vi.fn();
    const useCases = createApprovalUseCases({
      service: { expireDue: () => ["apr_1"] } as unknown as ApprovalService,
      approvals: { get: () => approval("expired"), listByRun: () => [] },
      runs: { get: () => run("run_1", "cancelled"), listAwaitingApproval: () => [] },
      bus: { ...bus, publish },
      chat: { resumeRun: () => ({ outcome: "not_resumable" }) },
      logger,
    });

    useCases.sweepExpiredApprovals();

    expect(publish).not.toHaveBeenCalled();
  });
});
