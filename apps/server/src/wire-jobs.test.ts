import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { migrateDatabase, openDatabase, type SqliteDatabase } from "@anton/database";
import { createSystemClock } from "./clock/system-clock.js";
import { createIdGenerator } from "./ids/create-id-generator.js";
import type { Logger } from "./logging/logger.js";
import { wireJobs } from "./wire-jobs.js";

const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

function silentLogger(lines: unknown[]): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: (fields) => void lines.push(fields),
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

it("runs a registered job in the background and logs no payload", async () => {
  const database = openDatabase({ path: ":memory:" });
  opened.push(database);
  migrateDatabase(database);
  const lines: unknown[] = [];
  const jobs = wireJobs({
    database,
    clock: createSystemClock(),
    ids: createIdGenerator(),
    logger: silentLogger(lines),
  });
  jobs.handlers.register({
    type: "demo",
    payloadSchema: z.object({ text: z.string() }),
    run: () => Promise.resolve(undefined),
  });
  const { job } = jobs.queue.enqueue({ type: "demo", payload: { text: "payload-canary" } });
  const deadline = Date.now() + 5000;
  while (jobs.queue.get(job.id)?.status !== "succeeded") {
    if (Date.now() > deadline) throw new Error("job did not finish");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await jobs.stop();
  expect(JSON.stringify(lines)).not.toContain("canary");
});
