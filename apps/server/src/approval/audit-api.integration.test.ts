import type { JsonObject } from "@anton/domain";
import { auditPageSchema } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { textScript } from "../application/chat-test-harness.js";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";
import { buildApp } from "../app/build-app.js";
import { createPinoLogger } from "../logging/create-logger.js";
import { createVaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import type { VaultFixture } from "../tools/obsidian-fixtures.test-support.js";
import { createRig } from "./approval-rig.test-support.js";
import type { Session } from "./approval-rig.test-support.js";

const SECRET = "sk-API-CANARY-0123456789abcdef";
const HEADERS = { host: "127.0.0.1:3000" };
const CREATE_ARGS: JsonObject = {
  folder: "Anton/Inbox",
  title: `Trip ${SECRET}`,
  body: `Body ${SECRET}`,
};

const vaults: VaultFixture[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const vault of vaults.splice(0)) await vault.close();
});

async function finishedRun(): Promise<{ session: Session; runId: string }> {
  const fixture = await createVaultFixture({ "Garden.md": "# Garden\n" }, [], ["Anton/Inbox"]);
  vaults.push(fixture);
  const session = createRig({ vault: fixture }).start();
  session.provider.enqueue([
    { type: "tool-call-complete", toolCall: { id: "c1", name: "obsidian.create", arguments: CREATE_ARGS } },
    { type: "done", finishReason: "tool_calls" },
  ]);
  session.provider.enqueue(textScript("Saved it."));
  const { runId } = session.ask(`save a note ${SECRET}`);
  await vi.waitFor(() => {
    expect(session.services.repositories.runs.get(runId)?.status).toBe("awaiting_approval");
  });
  const approval = session.services.repositories.approvals.listByRun(runId).at(-1);
  session.useCases.decideApproval(approval?.id ?? "", "approve", "user");
  await session.waitForTerminal(runId);
  await vi.waitFor(() => {
    expect(session.audit.list({ runId, type: "run.finished" }).items).toHaveLength(1);
  });
  return { session, runId };
}

function appFor(session: Session): FastifyInstance {
  const app = buildApp({
    loggerInstance: createPinoLogger({ level: "silent", secretValues: [] }),
    version: "test",
    now: () => Date.now(),
    access: TEST_ACCESS_POLICY,
    auditApi: { audit: session.audit },
  });
  apps.push(app);
  return app;
}

describe("GET /api/v1/audit", () => {
  it("returns a run's timeline in order and never carries a planted secret", async () => {
    const { session, runId } = await finishedRun();
    const app = appFor(session);
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/audit?runId=${runId}`,
      headers: HEADERS,
    });
    expect(response.statusCode).toBe(200);
    const page = auditPageSchema.parse(response.json());
    expect(page.items.map((event) => event.type)).toEqual([
      "run.started",
      "model.used",
      "policy.decision",
      "approval.created",
      "approval.decided",
      "policy.decision",
      "tool.requested",
      "approval.consumed",
      "tool.executed",
      "side_effect.outcome",
      "run.finished",
    ]);
    expect(response.body).not.toContain(SECRET);
    expect(response.body).not.toContain("Zwiebel");
    // Times never go backwards.
    const times = page.items.map((event) => event.occurredAt);
    expect([...times].sort()).toEqual(times);
  });

  it("filters by type, pages with a cursor and caps the limit", async () => {
    const { session, runId } = await finishedRun();
    const app = appFor(session);
    const get = (query: string) =>
      app.inject({ method: "GET", url: `/api/v1/audit?${query}`, headers: HEADERS });

    const policy = auditPageSchema.parse(
      (await get(`runId=${runId}&type=policy.decision`)).json(),
    );
    expect(policy.items).toHaveLength(2);

    const first = auditPageSchema.parse((await get(`runId=${runId}&limit=4`)).json());
    expect(first.items).toHaveLength(4);
    expect(first.hasMore).toBe(true);
    const second = auditPageSchema.parse(
      (await get(`runId=${runId}&limit=100&cursor=${first.nextCursor ?? ""}`)).json(),
    );
    expect(second.items).toHaveLength(7);
    expect(second.hasMore).toBe(false);
    expect(second.items[0]?.id).not.toBe(first.items[3]?.id);

    expect((await get("limit=201")).statusCode).toBe(400);
    expect((await get("limit=0")).statusCode).toBe(400);
    expect((await get("type=made.up")).statusCode).toBe(400);
    expect((await get("from=yesterday")).statusCode).toBe(400);
    expect((await get("cursor=garbage")).statusCode).toBe(400);
    expect((await get("extra=1")).statusCode).toBe(400);
    const future = auditPageSchema.parse(
      (await get("from=2999-01-01T00:00:00.000Z")).json(),
    );
    expect(future.items).toEqual([]);
  });

  it("is read-only: no route writes, edits or deletes, and a foreign Origin is refused", async () => {
    const { session } = await finishedRun();
    const app = appFor(session);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const response = await app.inject({ method, url: "/api/v1/audit", headers: HEADERS });
      expect(response.statusCode).toBe(404);
    }
    const foreignHost = await app.inject({
      method: "GET",
      url: "/api/v1/audit",
      headers: { host: "evil.example" },
    });
    expect(foreignHost.statusCode).not.toBe(200);
  });

  it("holds no planted secret anywhere in the audit table", async () => {
    const { session } = await finishedRun();
    const everything = JSON.stringify(session.db.prepare("SELECT * FROM audit_events").all());
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain("Zwiebel");
  });
});
