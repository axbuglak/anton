import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@anton/domain";
import { approvalDetailSchema, approvalListSchema } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApprovalQueries } from "./approval-queries.js";
import { createApprovalRoutesTestApp } from "./approval-api.test-support.js";
import { textScript } from "../application/chat-test-harness.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

// REAL routes, approval service, gate, loop and SQLite file. Only the model is scripted.

const vaults: VaultFixture[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const vault of vaults.splice(0)) await vault.close();
});

const SECRET_LOOKING = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef";
const CREATE_ARGS: JsonObject = {
  folder: "Anton/Inbox",
  title: "Berlin trip",
  body: `Pack the umbrella. <img onerror=x> ${SECRET_LOOKING}`,
};

function toolCall(id: string, args: JsonObject) {
  return [
    { type: "tool-call-complete", toolCall: { id, name: "obsidian.create", arguments: args } },
    { type: "done", finishReason: "tool_calls" },
  ] as const;
}

async function setup() {
  const fixture = await createVaultFixture({ "Garden.md": "# Garden\n" }, [], ["Anton/Inbox"]);
  vaults.push(fixture);
  const rig = createRig({ vault: fixture });
  const session = rig.start();
  const app = createApprovalRoutesTestApp(session, rig.clock);
  apps.push(app);
  return { fixture, session, app, rig };
}

async function waitPaused(session: Session, runId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
}

function pendingOf(session: Session, runId: string) {
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  if (approval === undefined) throw new Error("no approval");
  return approval;
}

const HEADERS = { host: "127.0.0.1:3000" };

async function post(app: FastifyInstance, id: string, action: string, payload?: unknown) {
  return app.inject({
    method: "POST",
    url: `/api/v1/approvals/${id}/${action}`,
    headers: HEADERS,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

/** Light-my-request returns `any` from json(); this gives the few fields these tests read a type. */
function jsonBody(response: { json: () => unknown }): {
  error: { code: string };
  arguments: unknown;
} {
  return response.json() as { error: { code: string }; arguments: unknown };
}

describe("approval routes", () => {
  it("lists pending approvals without arguments and serves them only in the detail", async () => {
    const { session, app } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);

    const list = await app.inject({ method: "GET", url: "/api/v1/approvals", headers: HEADERS });
    expect(list.statusCode).toBe(200);
    const parsedList = approvalListSchema.parse(list.json());
    expect(parsedList.items.map((item) => item.id)).toEqual([approval.id]);
    expect(parsedList.items[0]).toMatchObject({
      toolName: "obsidian.create",
      risk: "medium",
      status: "pending",
    });
    expect(list.body).not.toContain("umbrella");
    expect(list.body).not.toContain(SECRET_LOOKING);

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/approvals/${approval.id}`,
      headers: HEADERS,
    });
    const parsed = approvalDetailSchema.parse(detail.json());
    expect(parsed.argumentsHash).toBe(approval.argumentsHash);
    expect(parsed.arguments.state).toBe("shown");
    if (parsed.arguments.state !== "shown") return;
    expect(parsed.arguments.text).toContain("umbrella");
    expect(parsed.arguments.text).toContain("<img onerror=x>");
    // The redactor masks a key-shaped value before it leaves the server.
    expect(parsed.arguments.truncated).toBe(false);

    // Never in events or logs.
    const wire = JSON.stringify(session.events) + session.logs.join("\n");
    expect(wire).not.toContain("umbrella");
    expect(wire).not.toContain(SECRET_LOOKING);
  });

  it("rejects, the run continues with a declined result, a second ask is approved and the note is written", async () => {
    const { fixture, session, app } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Understood, not saved."));
    const first = session.ask("save a note");
    await waitPaused(session, first.runId);
    const firstApproval = pendingOf(session, first.runId);

    const rejected = await post(app, firstApproval.id, "reject");
    expect(rejected.json()).toEqual({ outcome: "decided", status: "rejected", resumed: true });
    await session.waitForTerminal(first.runId);
    expect(existsSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"))).toBe(false);
    expect(JSON.stringify(session.provider.requests.at(-1)?.messages)).toContain("user declined");

    // Reject then approve is refused: a decision is final.
    const late = await post(app, firstApproval.id, "approve", {
      argumentsHash: firstApproval.argumentsHash,
    });
    expect(late.statusCode).toBe(409);
    expect(jsonBody(late).error.code).toBe("approval_stale");

    session.provider.enqueue([...toolCall("call_2", CREATE_ARGS)]);
    session.provider.enqueue(textScript("Saved it."));
    const second = session.ask("save the note again");
    await waitPaused(session, second.runId);
    const approval = pendingOf(session, second.runId);

    const approved = await post(app, approval.id, "approve", {
      argumentsHash: approval.argumentsHash,
    });
    expect(approved.json()).toEqual({ outcome: "decided", status: "approved", resumed: true });
    await session.waitForTerminal(second.runId);
    expect(readFileSync(join(fixture.root, "Anton/Inbox/Berlin trip.md"), "utf8")).toContain(
      "umbrella",
    );

    // Approval and execution are linked in the stored records.
    const executions = session.services.repositories.toolExecutions.listByRun(second.runId);
    expect(executions).toHaveLength(1);
    expect(session.services.repositories.approvals.get(approval.id)).toMatchObject({
      status: "consumed",
      decidedBy: "user",
      toolExecutionId: executions[0]?.id,
    });

    // A double approve is refused and nothing runs twice.
    const again = await post(app, approval.id, "approve", {
      argumentsHash: approval.argumentsHash,
    });
    expect(again.statusCode).toBe(409);
    expect(session.services.repositories.toolExecutions.listByRun(second.runId)).toHaveLength(1);
    // Closed approvals never serve arguments again.
    const closed = await app.inject({
      method: "GET",
      url: `/api/v1/approvals/${approval.id}`,
      headers: HEADERS,
    });
    expect(jsonBody(closed).arguments).toEqual({ state: "not_shown" });
    expect(closed.body).not.toContain("umbrella");
  });

  it("refuses a wrong hash echo and changes nothing", async () => {
    const { session, app } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);

    const response = await post(app, approval.id, "approve", { argumentsHash: "0".repeat(64) });
    expect(response.statusCode).toBe(409);
    expect(jsonBody(response).error.code).toBe("approval_hash_mismatch");
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("pending");
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });

  it("answers expired for an overdue approval", async () => {
    const { session, app, rig } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);
    rig.clock.advance(11 * 60 * 1000);

    const response = await post(app, approval.id, "approve", {
      argumentsHash: approval.argumentsHash,
    });
    expect(response.statusCode).toBe(409);
    expect(jsonBody(response).error.code).toBe("approval_expired");
  });

  it("validates input: unknown id 404, malformed id 400, actor and extra fields refused", async () => {
    const { session, app } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);

    expect(
      (await post(app, "apr_UNKNOWN", "approve", { argumentsHash: "a".repeat(64) })).statusCode,
    ).toBe(404);
    // The echo is required.
    expect((await post(app, approval.id, "approve")).statusCode).toBe(400);
    expect((await post(app, approval.id, "approve", {})).statusCode).toBe(400);
    expect((await post(app, "nope", "approve", { argumentsHash: "a".repeat(64) })).statusCode).toBe(
      400,
    );
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/approvals/apr_UNKNOWN", headers: HEADERS }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await post(app, approval.id, "approve", {
          argumentsHash: approval.argumentsHash,
          actor: "model",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await post(app, approval.id, "approve", {
          argumentsHash: approval.argumentsHash,
          decidedBy: "user",
        })
      ).statusCode,
    ).toBe(400);
    expect((await post(app, approval.id, "approve", { argumentsHash: "short" })).statusCode).toBe(
      400,
    );
    expect((await post(app, approval.id, "reject", { reason: "x" })).statusCode).toBe(400);
    const badFilter = await app.inject({
      method: "GET",
      url: "/api/v1/approvals?status=all",
      headers: HEADERS,
    });
    expect(badFilter.statusCode).toBe(400);
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("pending");
  });

  it("refuses a foreign Origin on a decision and has no bulk route", async () => {
    const { session, app } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);

    const foreign = await app.inject({
      method: "POST",
      url: `/api/v1/approvals/${approval.id}/approve`,
      headers: { ...HEADERS, origin: "http://evil.example" },
    });
    expect(foreign.statusCode).toBe(403);
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("pending");
    for (const url of ["/api/v1/approvals/approve-all", "/api/v1/approvals/remember"]) {
      const response = await app.inject({ method: "POST", url, headers: HEADERS });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it("shows no arguments when the stored call does not match the approval hash", async () => {
    const { session } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);
    // Same repositories, but an approval whose hash no stored call produces.
    const queries = createApprovalQueries({
      approvals: {
        get: (id) => {
          const row = session.services.repositories.approvals.get(id);
          return row === null ? null : { ...row, argumentsHash: "a".repeat(64) };
        },
        listByStatus: () => [],
      },
      runs: session.services.repositories.runs,
      messages: session.services.repositories.messages,
      catalog: session.registry,
      redact: (text) => text,
      clock: { now: () => new Date() },
    });
    expect(queries.detail(approval.id)?.arguments).toEqual({ state: "mismatch" });
    expect(queries.isReviewable(approval.id)).toBe(false);
  });

  it("refuses to approve when the persisted call no longer matches, and nothing is decided", async () => {
    const { session, app } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);
    // Swap the persisted call's arguments behind the approval's back.
    const changed = session.db
      .prepare(
        "UPDATE messages SET content_json = replace(content_json, 'Berlin trip', 'Other trip') WHERE content_json LIKE '%Berlin trip%' AND role = 'assistant'",
      )
      .run();
    expect(Number(changed.changes)).toBeGreaterThan(0);

    const response = await post(app, approval.id, "approve", {
      argumentsHash: approval.argumentsHash,
    });
    expect(response.statusCode).toBe(409);
    expect(jsonBody(response).error.code).toBe("approval_not_reviewable");
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("pending");
  });

  it("never shows a truncated call as reviewable", async () => {
    const { session } = await setup();
    session.provider.enqueue([...toolCall("call_1", CREATE_ARGS)]);
    const { runId } = session.ask("save a note");
    await waitPaused(session, runId);
    const approval = pendingOf(session, runId);
    const queries = createApprovalQueries({
      approvals: session.services.repositories.approvals,
      runs: session.services.repositories.runs,
      messages: session.services.repositories.messages,
      catalog: session.registry,
      // An inflating redactor stands in for an abnormally large call.
      redact: (text) => text + "x".repeat(300_000),
      clock: { now: () => new Date() },
    });
    const shown = queries.detail(approval.id)?.arguments;
    expect(shown).toMatchObject({ state: "shown", truncated: true });
    expect(queries.isReviewable(approval.id)).toBe(false);
  });
});
