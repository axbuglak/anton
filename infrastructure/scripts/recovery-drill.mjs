// Restart recovery drill (PRD P10-03, ADR-0064).
//
//   pnpm recovery:drill [--out storage/recovery-drill.json] [--force]
//
// Starts the real server wiring with a scripted fake model on a TEMP data directory, makes a
// run wait on an approval, stalls another run mid-answer, SIGKILLs the server, queues one
// replay-safe and one non-replay-safe running job through the real queue library while the server
// is down, restarts, and checks run reconciliation, approval persistence, job lease recovery and
// that no side effect was repeated. It never reads a real database, vault or gateway key, and
// the result holds closed check names only. Needs a build (`pnpm exec tsc -b tsconfig.build.json`).
//
// Container variant (run on the target host, see docs/live-checks.md): `docker kill <container>`
// instead of the SIGKILL below, then `docker ps` must show the container healthy again.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import {
  killTracked,
  killTrackedNow,
  trackChild,
  writeResultFile,
} from "./benchmark-host/safety.mjs";
import { resolveOutPath } from "./recovery-drill/out-path.mjs";
import { evaluateDrill } from "./recovery-drill/verify.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ORIGIN = "http://localhost:5173";
const JSON_HEADERS = { "content-type": "application/json", origin: ORIGIN };
const STEP_TIMEOUT_MS = 30_000;
const POLL_MS = 50;
const LEASE_MS = 30_000;

function freePort() {
  return new Promise((res, rej) => {
    const probe = createServer();
    probe.once("error", rej);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => res(port));
    });
  });
}

function startServer(port, databasePath) {
  const env = {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "development",
    ANTON_HOST: "127.0.0.1",
    ANTON_PORT: String(port),
    ANTON_DATABASE_PATH: databasePath,
    ANTON_LOG_LEVEL: "silent",
  };
  return trackChild(
    spawn(
      process.execPath,
      ["--import", "tsx", join(repositoryRoot, "apps/server/src/dev/recovery-drill-server.ts")],
      { cwd: repositoryRoot, env, stdio: "ignore" },
    ),
  );
}

async function until(label, probe) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(POLL_MS);
  }
  throw new Error(`timeout: ${label}`);
}

function api(port) {
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: JSON_HEADERS,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
  };
  return {
    call,
    waitReady: () =>
      until("server ready", async () => {
        try {
          return (await fetch(`${base}/api/v1/ready`)).status === 200;
        } catch {
          return false;
        }
      }),
    async startRun(text) {
      const conversation = await call("POST", "/api/v1/conversations", {});
      const sent = await call("POST", `/api/v1/conversations/${conversation.body.id}/messages`, {
        text,
      });
      return sent.body.runId;
    },
    runStatus: async (runId) => (await call("GET", `/api/v1/runs/${runId}`)).body?.status,
  };
}

async function kill(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((res) => child.once("exit", res));
  child.kill(signal);
  await Promise.race([exited, sleep(10_000)]);
}

async function loadLibraries() {
  const load = (path) => import(pathToFileURL(join(repositoryRoot, path)).href);
  const database = await load("packages/database/dist/index.js");
  const jobs = await load("packages/jobs/dist/index.js");
  const ids = await load("apps/server/dist/ids/create-id-generator.js");
  return { database, jobs, createIdGenerator: ids.createIdGenerator };
}

/** While the server is down: two jobs the dead process was running, and one effect marker. */
async function queueJobsWhileDown(databasePath) {
  const { database, jobs, createIdGenerator } = await loadLibraries();
  const db = database.openDatabase({ path: databasePath });
  try {
    const clock = { now: () => new Date() };
    const queue = jobs.createSqliteJobQueue(db, { clock, ids: createIdGenerator() });
    const safe = queue.enqueue({ type: "drill.safe", payload: {}, replaySafe: true });
    const unsafe = queue.enqueue({ type: "drill.unsafe", payload: {}, replaySafe: false });
    // Claim both, as the killed worker had: each is `running` with a lease.
    for (let claimed = 0; claimed < 2; claimed += 1) queue.claimNext("drill-worker", LEASE_MS);
    // A recovered, replay-safe job must not be claimed by the new worker (it has no handler):
    // park it in the future so the check sees the recovery itself.
    db.prepare("UPDATE jobs SET scheduled_at = ? WHERE id = ?").run(
      new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      safe.job.id,
    );
    // The effect of the non-replay-safe job, already done before the crash.
    jobs.createEffectGuard(db, { clock }).runAtomic("drill.unsafe", unsafe.job.id, () => undefined);
    return { safeId: safe.job.id, unsafeId: unsafe.job.id };
  } finally {
    db.close();
  }
}

function readJobState(databasePath, ids) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const one = (id) => {
      const job = db
        .prepare("SELECT status, attempts, last_error_code FROM jobs WHERE id = ?")
        .get(id);
      const first = db
        .prepare(
          "SELECT outcome FROM job_attempts WHERE job_id = ? ORDER BY attempt_number LIMIT 1",
        )
        .get(id);
      return {
        status: job.status,
        attempts: job.attempts,
        lastErrorCode: job.last_error_code,
        firstAttemptOutcome: first?.outcome,
      };
    };
    const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return {
      jobs: { replaySafe: one(ids.safeId), nonReplaySafe: one(ids.unsafeId) },
      markers: count("job_effect_markers"),
      schedules: count("schedules"),
    };
  } finally {
    db.close();
  }
}

export async function runDrill() {
  const directory = mkdtempSync(join(os.tmpdir(), "anton-recovery-drill-"));
  const databasePath = join(directory, "anton.sqlite");
  const port = await freePort();
  let child;
  try {
    // 1. First process: one run waits on an approval, one is stalled mid-answer.
    child = startServer(port, databasePath);
    const first = api(port);
    await first.waitReady();
    const waitingRun = await first.startRun("/approve remind me");
    const approvalId = await until("approval pending", async () => {
      const list = await first.call("GET", "/api/v1/approvals");
      return list.body?.items?.[0]?.id;
    });
    const stalledRun = await first.startRun("/stall go");
    await until("stalled run streaming", async () => {
      const status = await first.runStatus(stalledRun);
      return status === "model_running" || status === "continuing_model";
    });

    // 2. The crash: SIGKILL, no shutdown hooks.
    await kill(child, "SIGKILL");
    const ids = await queueJobsWhileDown(databasePath);
    const before = readJobState(databasePath, ids);

    // 3. Restart on the same data.
    child = startServer(port, databasePath);
    const second = api(port);
    await second.waitReady();
    const readyHttp = (await fetch(`http://127.0.0.1:${port}/api/v1/ready`)).status;
    const stalledRunStatus = await second.runStatus(stalledRun);
    const waitingRunStatusAfterRestart = await second.runStatus(waitingRun);
    const approvalStatusAfterRestart = (await second.call("GET", `/api/v1/approvals/${approvalId}`))
      .body?.status;
    const firstDecide = await second.call("POST", `/api/v1/approvals/${approvalId}/reject`, {});
    const secondDecide = await second.call("POST", `/api/v1/approvals/${approvalId}/reject`, {});
    const waitingRunFinalStatus = await until("waiting run ends", async () => {
      const status = await second.runStatus(waitingRun);
      return ["completed", "failed", "cancelled"].includes(status) ? status : undefined;
    });
    await kill(child, "SIGTERM");
    const after = readJobState(databasePath, ids);

    return evaluateDrill({
      stalledRunStatus,
      waitingRunStatusAfterRestart,
      approvalStatusAfterRestart,
      firstDecideHttp: firstDecide.status,
      secondDecideHttp: secondDecide.status,
      waitingRunFinalStatus,
      readyHttp,
      jobs: after.jobs,
      markersBefore: before.markers,
      markersAfter: after.markers,
      schedulesAfter: after.schedules,
    });
  } finally {
    if (child !== undefined) await kill(child, "SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: { out: { type: "string" }, force: { type: "boolean" } },
  });
  // Validated before the drill runs, so a bad path costs nothing.
  const target = values.out === undefined ? undefined : resolveOutPath(values.out, repositoryRoot);
  const result = await runDrill();
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (target === undefined) process.stdout.write(text);
  else {
    mkdirSync(dirname(target), { recursive: true });
    writeResultFile(target, text, values.force === true);
  }
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // An interrupted drill must never leave its server running.
  process.on("exit", killTrackedNow);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      void killTracked(500).then(() => process.exit(130));
    });
  }
  main().catch((error) => {
    // A fixed line: no path, no env value.
    console.error(
      `recovery drill failed: ${error instanceof Error ? error.message.split("\n")[0] : "unknown"}`,
    );
    process.exit(2);
  });
}
