import { describe, expect, it } from "vitest";
import { expectApiError, useApiHarness } from "../api/api-test-harness.js";
import type { ApiHarness } from "../api/api-test-harness.js";
import { TASK_CHANGES_PER_MINUTE } from "../api/task-routes.js";
import { taskRigFor } from "../api/task-rig.test-support.js";
import type { TaskRig } from "../api/task-rig.test-support.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "../auth/setup-token.js";

// P7-09 (ADR-0059): the jobs dashboard is a security boundary. Read models carry no payload, no
// idempotency key and no error message; every action needs the CSRF header; nothing can create
// or edit a job or a schedule; the actions are rate limited per session.

const CSRF = { "x-anton-client": "web" };
const CANARY = "CANARY-secret-text-31337";

describe("the jobs dashboard read models", () => {
  const start = useApiHarness();

  it("never carries a payload, an idempotency key or an error message", async () => {
    const holder: { rig?: TaskRig } = {};
    const harness = await start({
      tasks: (database) => {
        holder.rig = taskRigFor(database);
        return holder.rig.deps;
      },
    });
    const { queue, schedules } = (holder.rig as TaskRig).deps;
    const { job } = queue.enqueue({
      type: "demo.work",
      payload: { token: CANARY, text: CANARY },
      idempotencyKey: `${CANARY}-key`,
      maxAttempts: 1,
      replaySafe: true,
    });
    const claim = queue.claimNext("worker-" + CANARY, 60_000);
    if (claim === undefined) throw new Error("no claim");
    // A buggy handler might try to store a message as the code: the store only accepts closed codes.
    queue.fail(claim, "handler_failed");
    schedules.create({
      when: { kind: "cron", cron: "0 9 * * *" },
      message: `${CANARY} ${"y".repeat(300)}`,
      timezone: "UTC",
      catchUp: "skip",
    });
    const bodies = [
      await harness.json("GET", "/api/v1/jobs"),
      await harness.json("GET", `/api/v1/jobs/${job.id}`),
      await harness.json("GET", "/api/v1/schedules"),
      await harness.json("POST", `/api/v1/jobs/${job.id}/retry`, {}),
    ];
    for (const response of bodies) {
      expect(response.status).toBe(200);
      // The reminder preview (the schedule list) is the one place its text may appear.
      if (response !== bodies[2]) {
        expect(response.text, "boundary broken: a payload or key left the server").not.toContain(
          CANARY.slice(0, 20),
        );
      }
      for (const word of ["payload", "idempotency", "leaseOwner", "workerId"]) {
        expect(response.text, word).not.toContain(word);
      }
    }
    // The reminder text only as a capped preview, with the canary cut at 80 characters at most.
    expect(bodies[2]?.text ?? "").not.toContain("y".repeat(100));
  });

  it("cannot create or edit a job or a schedule through any route", async () => {
    const harness = await start({ tasks: (database) => taskRigFor(database).deps });
    for (const [method, url] of [
      ["POST", "/api/v1/jobs"],
      ["PUT", "/api/v1/jobs/job_ABC"],
      ["PATCH", "/api/v1/jobs/job_ABC"],
      ["POST", "/api/v1/schedules"],
      ["PUT", "/api/v1/schedules/sch_ABC"],
      ["PATCH", "/api/v1/schedules/sch_ABC"],
      ["DELETE", "/api/v1/schedules/sch_ABC"],
    ] as const) {
      const response = await harness.json(method, url, { type: "demo", payload: { x: 1 } });
      expect([404, 405], `boundary broken: ${method} ${url} exists`).toContain(response.status);
    }
  });

  it("is limited to 30 changes a minute per session", async () => {
    expect(TASK_CHANGES_PER_MINUTE).toBe(30);
    const harness = await start({ tasks: (database) => taskRigFor(database).deps });
    for (let index = 0; index < TASK_CHANGES_PER_MINUTE; index += 1) {
      expectApiError(
        await harness.json("POST", "/api/v1/jobs/job_ABC/cancel", {}),
        404,
        "job_not_found",
      );
    }
    const limited = await harness.json("POST", "/api/v1/jobs/job_ABC/cancel", {});
    expectApiError(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toBeDefined();
    // Reads are not limited.
    expect((await harness.json("GET", "/api/v1/jobs")).status).toBe(200);
  });
});

describe("a browser session needs the CSRF header on every dashboard action", () => {
  const start = useApiHarness();

  async function pairedBrowser(harness: ApiHarness, clock: { now: () => Date }) {
    const shown: string[] = [];
    announceSetupToken({ store: harness.authStore, clock, show: (line) => shown.push(line) });
    const token = (shown.at(-1) ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
    const paired = await harness.request("POST", "/api/v1/auth/pair", {
      json: { token, label: "browser" },
      headers: { origin: harness.origin, ...CSRF },
    });
    const header = paired.headers["set-cookie"];
    const cookie = ((Array.isArray(header) ? header[0] : header) ?? "").split(";")[0] ?? "";
    return { cookie, origin: harness.origin };
  }

  it("each POST without the header is 403 and changes nothing; with it the action works", async () => {
    const clock = { now: () => new Date("2026-06-01T10:00:00.000Z") };
    const holder: { rig?: TaskRig } = {};
    const harness = await start({
      auth: { clock },
      tasks: (database) => {
        holder.rig = taskRigFor(database, { clock });
        return holder.rig.deps;
      },
    });
    const { cookie, origin } = await pairedBrowser(harness, clock);
    const { queue, schedules } = (holder.rig as TaskRig).deps;
    const { job } = queue.enqueue({ type: "demo.a", payload: {} });
    const schedule = schedules.create({
      when: { kind: "interval", everyMinutes: 10 },
      message: "hi",
      timezone: "UTC",
      catchUp: "skip",
    });
    for (const path of [
      `jobs/${job.id}/cancel`,
      `jobs/${job.id}/retry`,
      `schedules/${schedule.id}/pause`,
      `schedules/${schedule.id}/resume`,
    ]) {
      const refused = await harness.request("POST", `/api/v1/${path}`, {
        headers: { cookie, origin },
        json: {},
      });
      expect(refused.status, `boundary broken: POST ${path} had no CSRF check`).toBe(403);
    }
    expect(queue.get(job.id)?.status).toBe("queued");
    expect(schedules.list()[0]?.enabled).toBe(true);
    const allowed = await harness.request("POST", `/api/v1/schedules/${schedule.id}/pause`, {
      headers: { cookie, origin, ...CSRF },
      json: {},
    });
    expect(allowed.status).toBe(200);
  });
});
