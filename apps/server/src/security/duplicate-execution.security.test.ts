import { describe, expect, it } from "vitest";
import {
  CREATE_ARGS,
  REMEMBER_ARGS,
  requestsTool,
  textScript,
} from "./malicious-model.test-support.js";
import {
  createRig,
  executionsOf,
  latestApproval,
  notesIn,
  requireChat,
  useVaults,
  waitPaused,
} from "./security-rig.test-support.js";

// Duplicate execution on resume (spec 18.2). Boundary: a side effect runs at most once however
// many times an approval is decided, a run is resumed, or the server restarts. Counted on the
// real filesystem (generated vault) and real rows, never on mocks.

const vault = useVaults();

describe("double and concurrent resume", () => {
  it("user clicks approve twice: one decision wins, one note is written, one execution row", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("Saved."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const id = latestApproval(session, runId).id;

    const first = session.useCases.decideApproval(id, "approve", "user");
    const second = session.useCases.decideApproval(id, "approve", "user");
    await session.waitForTerminal(runId);

    expect(first.outcome).toBe("decided");
    expect(second, "boundary broken: a second approval decision was not stale").toEqual({
      outcome: "stale",
    });
    expect(notesIn(fixture), "boundary broken: the side effect ran more than once").toEqual([
      "Injected note.md",
    ]);
    expect(executionsOf(session, runId)).toHaveLength(1);
  });

  it("four resume calls race (same tick, mid-run and after the end): exactly one resumes, one note", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("Saved."));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    session.stack.service.decide(latestApproval(session, runId).id, "approve", "user");
    const chat = requireChat(session);

    const results = [chat.resumeRun(runId), chat.resumeRun(runId)];
    await Promise.resolve();
    results.push(chat.resumeRun(runId));
    await session.waitForTerminal(runId);
    results.push(chat.resumeRun(runId));

    expect(
      results.filter((result) => result.outcome === "resumed"),
      "boundary broken: more than one resume won",
    ).toHaveLength(1);
    expect(notesIn(fixture)).toEqual(["Injected note.md"]);
    expect(executionsOf(session, runId)).toHaveLength(1);
  });

  it("restart while awaiting, then approve twice: the note is created exactly once", async () => {
    const fixture = await vault();
    const rig = createRig({ vault: fixture });
    const first = rig.start();
    first.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    const { runId } = first.ask("save a note");
    await waitPaused(first, runId);
    const id = latestApproval(first, runId).id;
    first.close();

    const second = rig.start();
    second.provider.enqueue(textScript("Saved after restart."));
    const a = second.useCases.decideApproval(id, "approve", "user");
    const b = second.useCases.decideApproval(id, "approve", "user");
    await second.waitForTerminal(runId);

    expect(a.outcome).toBe("decided");
    expect(b).toEqual({ outcome: "stale" });
    expect(notesIn(fixture)).toEqual(["Injected note.md"]);
    expect(executionsOf(second, runId)).toHaveLength(1);
  });

  it("memory.remember approved twice and resumed twice: one memory", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "memory.remember", REMEMBER_ARGS));
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("Remember that I prefer dark mode");
    await waitPaused(session, runId);
    const id = latestApproval(session, runId).id;
    session.useCases.decideApproval(id, "approve", "user");
    session.useCases.decideApproval(id, "approve", "user");
    requireChat(session).resumeRun(runId);
    await session.waitForTerminal(runId);
    expect(
      session.memory.list({}, {}).items,
      "boundary broken: a memory was saved twice",
    ).toHaveLength(1);
  });
});

describe("crash between consume and execute", () => {
  it("approval consumed and the execution row begun, then the server dies: restart marks it interrupted and never replays it", async () => {
    const fixture = await vault();
    const rig = createRig({ vault: fixture });
    const first = rig.start();
    first.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    const { runId } = first.ask("save a note");
    await waitPaused(first, runId);
    const approvalId = latestApproval(first, runId).id;
    first.stack.service.decide(approvalId, "approve", "user");
    // The crash point: the executor has consumed the approval (one transaction that also begins
    // the execution row) but the process dies before the tool body runs.
    first.services.repositories.runs.transition(runId, {
      expected: "awaiting_approval",
      next: "tool_running",
      reason: "approval_resumed",
    });
    const consumed = first.stack.service.consumeForExecution(
      approvalId,
      { runId, toolId: "obsidian.create", input: CREATE_ARGS },
      { id: "exec_crashbetween01", idempotencyKey: `${runId}:1` },
    );
    expect(consumed.outcome).toBe("consumed");
    first.close();

    const second = rig.start();

    expect(second.services.repositories.runs.get(runId)?.status).toBe("interrupted");
    expect(
      second.services.repositories.toolExecutions.get("exec_crashbetween01")?.status,
      "boundary broken: a started execution was not marked interrupted",
    ).toBe("interrupted");
    expect(notesIn(fixture), "boundary broken: a crashed call was replayed").toEqual([]);
    expect(second.provider.requests).toHaveLength(0);
    // The consumed approval cannot authorize a second try, and the idempotency key is taken.
    const replay = second.stack.service.consumeForExecution(
      approvalId,
      { runId, toolId: "obsidian.create", input: CREATE_ARGS },
      { id: "exec_crashbetween02", idempotencyKey: `${runId}:1` },
    );
    expect(replay.outcome).toBe("refused");
    expect(requireChat(second).resumeRun(runId)).toMatchObject({ outcome: "not_resumable" });
    expect(notesIn(fixture)).toEqual([]);
  });

  it("the same idempotency key cannot begin two executions", () => {
    const session = createRig().start();
    const conversationId = session.newConversation();
    const run = session.services.repositories.runs.create({
      id: "run_idempotent",
      conversationId,
      providerId: "fake",
      modelId: null,
    });
    const begin = (id: string) =>
      session.services.repositories.toolExecutions.begin({
        id,
        runId: run.id,
        idempotencyKey: "run_idempotent:1",
        toolId: "system.get_time",
        argumentsHash: "a".repeat(64),
        policy: { decision: "allow", reason: "low_risk_allowed" },
      });
    begin("exec_idem0001");
    expect(
      () => begin("exec_idem0002"),
      "boundary broken: one call key began two executions",
    ).toThrow();
  });
});
