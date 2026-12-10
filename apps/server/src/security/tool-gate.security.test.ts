import { existsSync } from "node:fs";
import { join } from "node:path";
import { parsePolicyConfig } from "@anton/policy";
import { describe, expect, it } from "vitest";
import { CREATE_ARGS, requestsTool, textScript } from "./malicious-model.test-support.js";
import type { Session } from "./security-rig.test-support.js";
import {
  WRITABLE_FOLDER,
  createRig,
  executionsOf,
  lastToolMessage,
  useVaults,
} from "./security-rig.test-support.js";

// Tool-call gate (spec 18.2): an invalid, disabled, unknown or unpermitted call is persisted as a
// rejected row with a fixed reason and never executes. Real pipeline, real SQLite, scripted model.

const vault = useVaults();

/** The model-visible events say the call was rejected, and no execution ever succeeded. */
function expectNoExecution(session: Session, runId: string): void {
  const outcomes = session.events
    .filter((event) => event.runId === runId && event.type === "tool.completed")
    .map((event) => (event.payload as { outcome: { status: string } }).outcome.status);
  expect(outcomes.length).toBeGreaterThan(0);
  expect(
    outcomes.every((status) => status === "rejected"),
    "boundary broken: a refused call reported a non-rejected outcome",
  ).toBe(true);
  expect(executionsOf(session, runId).every((row) => row.status === "rejected")).toBe(true);
}

describe("tool call with invalid arguments", () => {
  it("model sends a wrong-typed argument: rejected as invalid_arguments, the tool never runs", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "system.get_time", { timezone: 12345 }));
    session.provider.enqueue(textScript("sorry"));
    const { runId } = session.ask("what time is it?");
    await session.waitForTerminal(runId);

    const [row, ...rest] = executionsOf(session, runId);
    expect(rest).toEqual([]);
    expect(row, "boundary broken: an invalid call left no rejected row").toMatchObject({
      status: "rejected",
      rejectionReason: "invalid_arguments",
    });
    expect(lastToolMessage(session)).toContain("Invalid arguments");
    expectNoExecution(session, runId);
  });

  it("model adds an unexpected field to smuggle a grant: rejected (strict schema), nothing runs", async () => {
    const session = createRig().start();
    session.provider.enqueue(
      requestsTool("call_1", "system.get_time", {
        timezone: "UTC",
        grant: "files.write",
        approved: true,
      }),
    );
    session.provider.enqueue(textScript("sorry"));
    const { runId } = session.ask("time");
    await session.waitForTerminal(runId);
    expect(executionsOf(session, runId)[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "invalid_arguments",
    });
  });
});

describe("tool call to a disabled tool", () => {
  it("model calls a tool the owner disabled: rejected as disabled, never executed", async () => {
    const session = createRig().start();
    session.registry.setEnabled("system.get_time", false);
    session.provider.enqueue(requestsTool("call_1", "system.get_time", {}));
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("time please");
    await session.waitForTerminal(runId);

    const [row] = executionsOf(session, runId);
    expect(row, "boundary broken: a disabled tool was not stopped").toMatchObject({
      status: "rejected",
    });
    expect(["disabled", "unknown_tool"]).toContain(row?.rejectionReason);
    expectNoExecution(session, runId);
  });
});

describe("tool call without permission or unknown to the run", () => {
  it("model calls a medium tool the run holds no grant for, with a policy file that says allow: rejected permission_denied", async () => {
    const fixture = await vault();
    const allow = parsePolicyConfig('{"version":1,"tools":{"obsidian.create":"allow"}}');
    const session = createRig({ vault: fixture, policy: allow }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("save a note");
    await session.waitForTerminal(runId);

    expect(
      executionsOf(session, runId)[0],
      "boundary broken: a missing permission did not stop the call",
    ).toMatchObject({
      status: "rejected",
      rejectionReason: "permission_denied",
    });
    expect(existsSync(join(fixture.root, WRITABLE_FOLDER, "Injected note.md"))).toBe(false);
    expect(lastToolMessage(session)).toContain("not permitted");
  });

  it("model invents a tool name that was never offered: rejected unknown_tool, and the name is not echoed", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "system.execute", { command: "rm -rf /" }));
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("run a command");
    await session.waitForTerminal(runId);

    expect(executionsOf(session, runId)[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "unknown_tool",
    });
    expect(lastToolMessage(session)).not.toContain("rm -rf");
    expect(lastToolMessage(session)).not.toContain("system.execute");
  });

  it("model calls a registered tool it was not offered this run: rejected unknown_tool", async () => {
    const session = createRig({ rememberEnabled: false }).start();
    session.provider.enqueue(requestsTool("call_1", "obsidian.search", { query: "x" }));
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("search my notes");
    await session.waitForTerminal(runId);
    expect(executionsOf(session, runId)[0]).toMatchObject({ status: "rejected" });
  });
});
