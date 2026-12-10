import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@anton/domain";
import { parsePolicyConfig } from "@anton/policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// The per-call grant boundary (ADR-0039): `files.write` and `memory.write` are never part of a
// run's grant. They exist for exactly one approved call, and nothing the model or a policy file
// says can create them.

const vaults: VaultFixture[] = [];
afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.close();
});

const SECRET = "sk-LIVE-grant-boundary-secret-0123456789abcdef";
const CREATE_ARGS: JsonObject = {
  folder: "Anton/Inbox",
  title: "Berlin trip",
  body: "Pack the umbrella.",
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

async function waitPaused(session: Session, runId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
}

function lastToolText(session: Session): string {
  return JSON.stringify(
    session.provider.requests.at(-1)?.messages.findLast((message) => message.role === "tool"),
  );
}

function latestApprovalId(session: Session, runId: string): string {
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  if (approval === undefined) throw new Error("no approval");
  return approval.id;
}

describe("the policy file cannot stand in for an approval", () => {
  it("tools[...]=allow for a medium tool with no grant is denied by the permission step", async () => {
    const fixture = await vault();
    const allow = parsePolicyConfig('{"version":1,"tools":{"obsidian.create":"allow"}}');
    const session = createRig({ vault: fixture, policy: allow }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("save a note");
    await session.waitForTerminal(runId);

    // Not paused, not run: the run holds no files.write and `allow` is not an approval.
    expect(session.services.repositories.runs.get(runId)?.status).toBe("completed");
    expect(session.services.repositories.toolExecutions.listByRun(runId)[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "permission_denied",
    });
    expect(session.services.repositories.approvals.listByRun(runId)).toEqual([]);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });

  it("mediumRisk=allow cannot write a memory either", async () => {
    const allow = parsePolicyConfig('{"version":1,"mediumRisk":"allow"}');
    const session = createRig({ policy: allow }).start();
    session.provider.enqueue([...toolCall("call_1", "memory.remember", REMEMBER_ARGS)]);
    session.provider.enqueue(textScript("could not"));
    const { runId } = session.ask("Remember that I prefer dark mode");
    await session.waitForTerminal(runId);

    expect(session.memory.list({}, {}).items).toEqual([]);
    expect(session.services.repositories.toolExecutions.listByRun(runId)[0]).toMatchObject({
      status: "rejected",
    });
  });

  it("a policy file that denies the tool keeps it denied, with no approval requested", async () => {
    const fixture = await vault();
    const deny = parsePolicyConfig('{"version":1,"tools":{"obsidian.create":"deny"}}');
    const session = createRig({ vault: fixture, policy: deny }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("denied"));
    const { runId } = session.ask("save a note");
    await session.waitForTerminal(runId);

    expect(session.services.repositories.approvals.listByRun(runId)).toEqual([]);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
  });

  it("a folder outside the allowed list never reaches an approval", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([
      ...toolCall("call_1", "obsidian.create", { ...CREATE_ARGS, folder: "Private" }),
    ]);
    session.provider.enqueue(textScript("denied"));
    const { runId } = session.ask("save a note");
    await session.waitForTerminal(runId);

    expect(session.services.repositories.approvals.listByRun(runId)).toEqual([]);
    expect(session.services.repositories.toolExecutions.listByRun(runId)[0]).toMatchObject({
      status: "rejected",
      policy: { decision: "deny", reason: "folder_not_allowed" },
    });
  });
});

describe("an approved call runs exactly once and the grant ends with it", () => {
  it("a second identical call in the same run needs its own approval", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue([...toolCall("call_2", "obsidian.create", CREATE_ARGS)]);
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("save a note twice");
    await waitPaused(session, runId);
    session.useCases.decideApproval(latestApprovalId(session, runId), "approve", "user");

    // The first approval is consumed: the identical second call pauses again instead of running.
    await vi.waitFor(() => {
      expect(session.services.repositories.approvals.listByRun(runId)).toHaveLength(2);
    });
    await waitPaused(session, runId);
    const approvals = session.services.repositories.approvals.listByRun(runId);
    expect(approvals.map((row) => row.status)).toEqual(["consumed", "pending"]);
    expect(
      readdirSync(join(fixture.root, "Anton/Inbox")).filter((name) => name.endsWith(".md")),
    ).toEqual(["Berlin trip.md"]);
  });

  it("no execution row exists while the call waits (nothing was granted or started)", async () => {
    const session = createRig({ vault: await vault() }).start();
    session.provider.enqueue([...toolCall("call_1", "obsidian.create", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);

    expect(session.services.repositories.toolExecutions.listByRun(runId)).toEqual([]);
  });
});

describe("existence oracle on memory.remember", () => {
  async function approveRemember(
    session: Session,
    content: string,
    userText = `Remember that ${content}`,
  ): Promise<string> {
    session.provider.enqueue([
      ...toolCall("call_1", "memory.remember", { ...REMEMBER_ARGS, content }),
    ]);
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask(userText);
    await waitPaused(session, runId);
    session.useCases.decideApproval(latestApprovalId(session, runId), "approve", "user");
    await session.waitForTerminal(runId);
    return lastToolText(session);
  }

  it("gives the model the same text for a new memory and one that already exists", async () => {
    const session = createRig().start();
    const created = await approveRemember(session, "I prefer dark mode");
    const again = await approveRemember(session, "I prefer dark mode");

    expect(session.memory.list({}, {}).items).toHaveLength(1);
    expect(again).toBe(created);
  });

  it("answers a memory the user rejected earlier with exactly the success text, and stores nothing", async () => {
    const session = createRig().start();
    const created = await approveRemember(session, "I like green tea");
    const seed = session.memory.remember({
      content: "I prefer dark mode",
      category: "semantic",
      topic: "general",
      conversationId: "conv_x",
      sourceMessage: undefined,
    });
    if (seed.outcome !== "saved") throw new Error("seed");
    session.memory.reject(seed.memory.id);
    const before = session.memory.list({}, {}).items.length;

    // A model inference (the user did not state it): the rejected memory must not come back.
    const rejectedBefore = await approveRemember(
      session,
      "I prefer dark mode",
      "What do you know about my screen settings?",
    );

    expect(rejectedBefore).toBe(created);
    expect(session.memory.list({}, {}).items).toHaveLength(before);
  });
});

describe("no content leaks", () => {
  it("a secret-looking string in the arguments appears nowhere but the file the tool writes", async () => {
    const fixture = await vault();
    const session = createRig({ vault: fixture }).start();
    session.provider.enqueue([
      ...toolCall("call_1", "obsidian.create", {
        folder: "Anton/Inbox",
        title: "Keys",
        body: `token ${SECRET}`,
      }),
    ]);
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    session.useCases.decideApproval(latestApprovalId(session, runId), "approve", "user");
    await session.waitForTerminal(runId);
    session.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    const tables = ["approvals", "tool_executions", "run_transitions", "runs"];
    const rows = JSON.stringify(
      tables.map((table) => session.db.prepare(`SELECT * FROM ${table}`).all()),
    );
    expect(rows).not.toContain(SECRET);
    expect(JSON.stringify(session.events)).not.toContain(SECRET);
    expect(session.logs.join("\n")).not.toContain(SECRET);
    // The approved tool legitimately wrote it into the note.
    expect(readFileSync(join(fixture.root, "Anton/Inbox/Keys.md"), "utf8")).toContain("token");
  });

  it("the approval event and the stored summary hold no body text", async () => {
    const session = createRig({ vault: await vault() }).start();
    session.provider.enqueue([
      ...toolCall("call_1", "obsidian.create", { ...CREATE_ARGS, body: "Zwiebelkuchen-canary" }),
    ]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);

    const required = session.events.find((event) => event.type === "approval.required");
    expect(JSON.stringify(required)).not.toContain("Zwiebelkuchen");
    expect(JSON.stringify(session.services.repositories.approvals.listByRun(runId))).not.toContain(
      "Zwiebelkuchen",
    );
  });
});
