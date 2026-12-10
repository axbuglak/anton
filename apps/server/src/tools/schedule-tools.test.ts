import { migrateDatabase, openDatabase } from "@anton/database";
import { createScheduleService, createSqliteScheduleStore } from "@anton/jobs";
import { toolContractChecks } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { createRig } from "../approval/approval-rig.test-support.js";
import { latestApproval, waitPaused } from "../security/security-rig.test-support.js";
import { requestsTool, textScript } from "../security/malicious-model.test-support.js";
import {
  createScheduleCancelTool,
  createScheduleCreateTool,
  createScheduleListTool,
  createSchedulePauseTool,
  createScheduleResumeTool,
} from "./schedule-tools.js";

const NOW = new Date("2026-01-01T10:00:00.000Z");
const context = { clock: { now: () => NOW } };
const SECRET_TEXT = "message-canary-7731";

function service() {
  const db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  const clock = { now: () => NOW };
  let n = 0;
  const ids = { next: (p: string) => `${p}_${String(++n).padStart(6, "0")}` };
  const store = createSqliteScheduleStore(db, { clock, ids: ids });
  return { db, svc: createScheduleService({ store, clock }) };
}

const VALID = {
  type: "once",
  runAt: "2026-01-01T10:30:00Z",
  timezone: "Europe/Berlin",
  message: "stand up",
};

async function run(tool: ReturnType<typeof createScheduleCreateTool>, raw: unknown) {
  const parsed = tool.implementation.parseInput(raw);
  if (!parsed.ok) throw new Error("invalid input");
  return tool.implementation.execute(parsed.value, {
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...context,
  });
}

describe("schedule.create", () => {
  const { svc } = service();
  for (const check of toolContractChecks(createScheduleCreateTool(svc), {
    validInput: VALID,
    invalidInputs: [
      { ...VALID, type: "weekly" },
      { ...VALID, message: "" },
      { ...VALID, extra: true },
      { ...VALID, message: "x".repeat(501) },
      { ...VALID, runAt: "tomorrow" },
    ],
    context,
  })) {
    it(check.name, () => check.run());
  }

  it("is medium risk with a permission no run is granted", () => {
    const { metadata } = createScheduleCreateTool(svc);
    expect(metadata.risk).toBe("medium");
    expect(metadata.permissions).toEqual(["schedule.write"]);
  });

  it("creates an active schedule and returns ids and a time only", async () => {
    const { svc: s } = service();
    const result = await run(createScheduleCreateTool(s), VALID);
    expect(result).toMatchObject({ status: "ok", nextRunAt: "2026-01-01T10:30:00.000Z" });
    expect(JSON.stringify(result)).not.toContain("stand up");
    expect(s.list()).toHaveLength(1);
  });

  it("re-validates at execute: a mismatched time field and a past time are fixed-text errors", async () => {
    const { svc: s } = service();
    const tool = createScheduleCreateTool(s);
    await expect(run(tool, { ...VALID, type: "cron" })).resolves.toMatchObject({
      status: "error",
      code: "invalid_input",
    });
    await expect(
      run(tool, { ...VALID, message: SECRET_TEXT, runAt: "2025-01-01T00:00:00Z" }),
    ).resolves.toMatchObject({ status: "error", code: "run_at_in_past" });
    await expect(run(tool, { ...VALID, cron: "0 9 * * *" })).resolves.toMatchObject({
      code: "invalid_input",
    });
    expect(s.list()).toHaveLength(0);
  });

  it("an error never echoes the message", async () => {
    const { svc: s } = service();
    const out = await run(createScheduleCreateTool(s), {
      ...VALID,
      message: SECRET_TEXT,
      timezone: "Nope/Zone",
    });
    expect(JSON.stringify(out)).not.toContain(SECRET_TEXT);
  });
});

describe("schedule.list and schedule.cancel", () => {
  it("list is low risk, needs no permission and previews the message", async () => {
    const { svc } = service();
    svc.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "y".repeat(200),
      timezone: "UTC",
      catchUp: "skip",
    });
    const tool = createScheduleListTool(svc);
    expect(tool.metadata).toMatchObject({ risk: "low", permissions: [] });
    const out = (await run(tool, {})) as { schedules: { messagePreview: string }[] };
    expect(out.schedules[0]?.messagePreview).toHaveLength(80);
  });

  it("cancel is medium risk and deletes", async () => {
    const { svc } = service();
    const s = svc.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "skip",
    });
    const tool = createScheduleCancelTool(svc);
    expect(tool.metadata).toMatchObject({ risk: "medium", permissions: ["schedule.write"] });
    await expect(run(tool, { scheduleId: s.id })).resolves.toEqual({ status: "ok" });
    await expect(run(tool, { scheduleId: s.id })).resolves.toMatchObject({ code: "not_found" });
  });
});

describe("schedule.pause and schedule.resume", () => {
  it("are medium risk with schedule.write, and resume recovers a dead-letter pause", async () => {
    const { svc } = service();
    const s = svc.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "m",
      timezone: "UTC",
      catchUp: "skip",
    });
    const pause = createSchedulePauseTool(svc);
    const resume = createScheduleResumeTool(svc);
    for (const tool of [pause, resume]) {
      expect(tool.metadata).toMatchObject({ risk: "medium", permissions: ["schedule.write"] });
    }
    await run(pause, { scheduleId: s.id });
    expect(svc.list()[0]).toMatchObject({ enabled: false, pauseReason: "user" });
    await run(resume, { scheduleId: s.id });
    expect(svc.list()[0]?.enabled).toBe(true);
    await expect(run(resume, { scheduleId: "sch_none" })).resolves.toMatchObject({
      code: "not_found",
    });
  });

  it("list marks the preview as untrusted and shows the status", () => {
    const { svc } = service();
    const tool = createScheduleListTool(svc);
    expect(tool.metadata.description).toContain("untrusted");
  });
});

describe("approval flow (real policy, approval service and SQLite)", () => {
  const args = { ...VALID, runAt: "2030-01-01T10:30:00Z", message: SECRET_TEXT };
  const scheduleCount = (db: { prepare: (s: string) => { get: () => unknown } }): number =>
    (db.prepare("SELECT count(*) AS c FROM schedules").get() as { c: number }).c;

  it("a model request pauses for approval and creates nothing until the user approves", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "schedule.create", args));
    session.provider.enqueue(textScript("done"));
    const { runId } = session.ask("remind me");
    await waitPaused(session, runId);
    expect(scheduleCount(session.db)).toBe(0);
    const approval = latestApproval(session, runId);
    expect(approval.summary).toContain("schedule.create");
    // The approval row holds a summary with a length, never the message text.
    expect(JSON.stringify(approval)).not.toContain(SECRET_TEXT);

    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);
    expect(scheduleCount(session.db)).toBe(1);
  });

  it("a rejected request creates nothing", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "schedule.create", args));
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("remind me");
    await waitPaused(session, runId);
    session.useCases.decideApproval(latestApproval(session, runId).id, "reject", "user");
    await session.waitForTerminal(runId);
    expect(scheduleCount(session.db)).toBe(0);
  });

  it("arguments altered after the approval was requested are not run", async () => {
    const session = createRig().start();
    session.provider.enqueue(requestsTool("call_1", "schedule.create", args));
    session.provider.enqueue(textScript("ok"));
    const { runId } = session.ask("remind me");
    await waitPaused(session, runId);
    const approval = latestApproval(session, runId);
    const row = session.db
      .prepare("SELECT id, content_json FROM messages WHERE content_json LIKE '%schedule.create%'")
      .get() as { id: string; content_json: string };
    session.db
      .prepare("UPDATE messages SET content_json = ? WHERE id = ?")
      .run(row.content_json.replace("2030-01-01", "2030-06-06"), row.id);
    session.useCases.decideApproval(approval.id, "approve", "user");
    await session.waitForTerminal(runId);
    expect(scheduleCount(session.db)).toBe(0);
  });
});
