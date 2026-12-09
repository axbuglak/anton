import { RepositoryError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { ToolPipelineError } from "../contracts.js";
import type { ExecutionDraft } from "../contracts.js";
import { createFakeToolExecutionRepository } from "../testing/fake-tool-execution-repository.js";
import {
  callOf,
  createExecutorHarness,
  createSequentialIds,
  defineEchoTool,
} from "../testing/executor-harness.js";
import { runFinalGuard } from "./final-guard.js";
import { parseArguments } from "./parse-arguments.js";
import { createResolveToolStep } from "./resolve-tool.js";

async function parsedDraft(
  harness: ReturnType<typeof createExecutorHarness>,
  scopeOverrides: Parameters<typeof harness.scope>[0] = {},
): Promise<ExecutionDraft> {
  const start: ExecutionDraft = { call: callOf("test.echo"), scope: harness.scope(scopeOverrides) };
  const resolved = await createResolveToolStep(harness.registry)(start);
  if (resolved.kind !== "continue") throw new Error("setup failed");
  const parsed = await parseArguments(resolved.draft);
  if (parsed.kind !== "continue") throw new Error("setup failed");
  // What the policy step leaves on a draft it allowed. The guard refuses a draft without it.
  return { ...parsed.draft, policy: { decision: "allow", reason: "low_risk_allowed" } };
}

function guardDeps(harness: ReturnType<typeof createExecutorHarness>) {
  return {
    catalog: harness.registry,
    executions: harness.repository,
    ids: createSequentialIds(),
  };
}

describe("runFinalGuard", () => {
  it("records a running intent row keyed by run and call ordinal", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness, { callOrdinal: 7 });

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result.kind).toBe("proceed");
    expect(harness.repository.rows).toHaveLength(1);
    expect(harness.repository.rows[0]).toMatchObject({
      status: "running",
      idempotencyKey: "run_test:7",
      toolId: "test.echo",
      argumentsHash: draft.argumentsHash,
    });
  });

  it("hands over the validated input as single-use", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result.kind === "proceed" && result.input.take()).toBe(draft.validated);
    expect(() => result.kind === "proceed" && result.input.take()).toThrow();
  });

  it("records a cancelled row and does not proceed when the run was aborted", async () => {
    const harness = createExecutorHarness();
    const controller = new AbortController();
    controller.abort();
    const draft = await parsedDraft(harness, { signal: controller.signal });

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result.kind).toBe("cancelled");
    expect(harness.repository.rows).toHaveLength(1);
    expect(harness.repository.rows[0]).toMatchObject({ status: "cancelled", toolId: "test.echo" });
  });

  it("rejects as disabled when the live flag is off even though the snapshot was enabled", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    harness.registry.setEnabled("test.echo", false);

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result).toMatchObject({ kind: "rejected", reason: "disabled" });
    expect(harness.repository.rows[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "disabled",
    });
  });

  it("reports a duplicate key and writes nothing", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    runFinalGuard(guardDeps(harness), draft);

    const second = runFinalGuard(guardDeps(harness), draft);

    expect(second).toMatchObject({ kind: "rejected", reason: "duplicate_call" });
    expect(harness.repository.rows).toHaveLength(1);
  });

  it("reports a duplicate on the cancelled path as duplicate_call", async () => {
    const harness = createExecutorHarness();
    const controller = new AbortController();
    const draft = await parsedDraft(harness, { signal: controller.signal });
    runFinalGuard(guardDeps(harness), draft);
    controller.abort();

    const second = runFinalGuard(guardDeps(harness), draft);

    expect(second).toMatchObject({ kind: "rejected", reason: "duplicate_call" });
  });

  it("fails closed with ToolPipelineError when the intent row cannot be stored", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    harness.repository.faults.failBegin = new RepositoryError("invalid_tool_execution");

    expect(() => runFinalGuard(guardDeps(harness), draft)).toThrow(ToolPipelineError);
  });

  it("fails closed when a non-repository error escapes the store", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    harness.repository.faults.failBegin = new Error("disk I/O error SENTINEL-sk-test-123");

    try {
      runFinalGuard(guardDeps(harness), draft);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ToolPipelineError);
      expect(JSON.stringify(error)).not.toContain("SENTINEL");
      expect((error as Error).message).not.toContain("SENTINEL");
    }
  });

  it("fails closed when the key would exceed the length the store accepts", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness, { runId: `run_${"a".repeat(200)}` });

    expect(() => runFinalGuard(guardDeps(harness), draft)).toThrow(ToolPipelineError);
    expect(harness.repository.rows).toHaveLength(0);
  });

  it.each([
    ["zero", 0],
    ["a negative number", -1],
    ["a fraction", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["an unsafe integer", 1e21],
  ])("fails closed for a call ordinal that is %s", async (_label, callOrdinal) => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness, { callOrdinal });

    expect(() => runFinalGuard(guardDeps(harness), draft)).toThrow(ToolPipelineError);
    expect(harness.repository.rows).toHaveLength(0);
  });

  it("rejects as invalid_arguments, records the row and does not proceed when the input changed after hashing", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    (draft.input as Record<string, unknown>)["text"] = "changed after the hash";

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result).toMatchObject({ kind: "rejected", reason: "invalid_arguments" });
    expect(harness.repository.rows).toHaveLength(1);
    expect(harness.repository.rows[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "invalid_arguments",
      argumentsHash: draft.argumentsHash,
    });
  });

  it("rejects as invalid_arguments when the changed input can no longer be canonicalised", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    (draft.input as Record<string, unknown>)["self"] = draft.input;

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result).toMatchObject({ kind: "rejected", reason: "invalid_arguments" });
  });

  it("lets a duplicate key win over a changed input", async () => {
    const harness = createExecutorHarness();
    const draft = await parsedDraft(harness);
    runFinalGuard(guardDeps(harness), draft);
    (draft.input as Record<string, unknown>)["text"] = "changed";

    const second = runFinalGuard(guardDeps(harness), draft);

    expect(second).toMatchObject({ kind: "rejected", reason: "duplicate_call" });
    expect(harness.repository.rows).toHaveLength(1);
  });

  it("keeps the repository free of rows for an untouched fake", () => {
    expect(createFakeToolExecutionRepository().rows).toEqual([]);
  });

  it("is a synchronous function, so nothing can run between its checks and the caller", async () => {
    const harness = createExecutorHarness({ tools: [defineEchoTool()] });
    const draft = await parsedDraft(harness);

    const result = runFinalGuard(guardDeps(harness), draft);

    expect(result).not.toBeInstanceOf(Promise);
  });

  it.each([
    ["no policy outcome", undefined],
    [
      "a require_approval outcome",
      { decision: "require_approval", reason: "medium_risk_needs_approval" },
    ],
    ["a deny outcome", { decision: "deny", reason: "folder_not_allowed" }],
  ] as const)(
    "refuses to start a call with %s and records it as rejected",
    async (_name, policy) => {
      const harness = createExecutorHarness();
      const parsed = await parsedDraft(harness);
      const withoutPolicy: ExecutionDraft = { ...parsed };
      delete (withoutPolicy as { policy?: unknown }).policy;
      const draft: ExecutionDraft =
        policy === undefined ? withoutPolicy : { ...withoutPolicy, policy };

      const result = runFinalGuard(guardDeps(harness), draft);

      expect(result.kind).toBe("rejected");
      expect(result.kind === "rejected" && result.reason).toBe("policy_denied");
      expect(harness.repository.rows).toHaveLength(1);
      expect(harness.repository.rows[0]).toMatchObject({
        status: "rejected",
        rejectionReason: "policy_denied",
        policy: policy ?? { decision: "deny", reason: "policy_error" },
      });
      expect(harness.repository.rows.some((row) => row.status === "running")).toBe(false);
    },
  );
});
