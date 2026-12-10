// The measurements of the host benchmark (P10-05). Every function works in a temp directory it
// is given, never in the configured database or a real vault, and returns plain data.
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { statSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { clearInterval, clearTimeout, setInterval } from "node:timers";
import { join } from "node:path";
import { summarize, round } from "./stats.mjs";
import { benchError, trackChild } from "./safety.mjs";

const BYTES_PER_MB = 1024 * 1024;
const HEALTH_PATH = "/api/v1/health";
const HEALTH_POLL_MS = 20;
const HEALTH_TIMEOUT_MS = 60_000;
const SAMPLE_INTERVAL_MS = 50;
const SETTLE_MS = 1_000;
const STOP_TIMEOUT_MS = 15_000;
const DEV_ORIGIN = "http://localhost:5173";
const MESSAGE_CHARS = 800;
// Stated assumption for the per-day extrapolation, overridable on the command line.
export const DEFAULT_CONVERSATIONS_PER_DAY = 20;
export const MESSAGES_PER_CONVERSATION = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowMs = () => performance.now();

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Resident set size in MB of a process, through ps (macOS and Linux). */
export function rssMb(pid) {
  const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  return Number(out.trim()) / 1024;
}

async function waitHealthy(port, child) {
  const deadline = nowMs() + HEALTH_TIMEOUT_MS;
  while (nowMs() < deadline) {
    if (child.exitCode !== null) throw benchError("spawn_failed");
    try {
      const response = await fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await sleep(HEALTH_POLL_MS);
  }
  throw benchError("timeout");
}

/**
 * Spawns the built server with a minimal environment (nothing from the user's shell or .env),
 * so a run is the same on every machine and cannot pick up a real database or key.
 */
export function startServer({ repositoryRoot, port, databasePath }) {
  const env = {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "development",
    ANTON_HOST: "127.0.0.1",
    ANTON_PORT: String(port),
    ANTON_DATABASE_PATH: databasePath,
    ANTON_LOG_LEVEL: "silent",
  };
  const child = trackChild(
    spawn(process.execPath, [join(repositoryRoot, "apps/server/dist/main.js")], {
      cwd: repositoryRoot,
      env,
      stdio: "ignore",
    }),
  );
  const startedAt = nowMs();
  return {
    child,
    ready: async () => {
      await waitHealthy(port, child);
      return nowMs() - startedAt;
    },
  };
}

export function stopServer(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function burst(port, requests, concurrency, onRound) {
  const base = `http://127.0.0.1:${port}`;
  const headers = { "content-type": "application/json", origin: DEV_ORIGIN };
  let sent = 0;
  const worker = async () => {
    while (sent < requests) {
      const index = sent;
      sent += 1;
      const response =
        index % 2 === 0
          ? await fetch(`${base}/api/v1/conversations`, { method: "POST", headers, body: "{}" })
          : await fetch(`${base}/api/v1/conversations`, { headers });
      await response.arrayBuffer();
      onRound();
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}

/** Startup, idle and peak memory, then restart recovery, all on one temp database. */
export async function measureServer({ repositoryRoot, directory, burstRequests }) {
  const port = await freePort();
  const databasePath = join(directory, "server.sqlite");
  const first = startServer({ repositoryRoot, port, databasePath });
  try {
    const startupMs = await first.ready();
    await sleep(SETTLE_MS);
    const idle = rssMb(first.child.pid);
    let peak = idle;
    const sampler = setInterval(() => {
      peak = Math.max(peak, rssMb(first.child.pid));
    }, SAMPLE_INTERVAL_MS);
    try {
      await burst(port, burstRequests, 8, () => {
        peak = Math.max(peak, rssMb(first.child.pid));
      });
    } finally {
      clearInterval(sampler);
    }
    await stopServer(first.child);

    // Recovery: the same database, now with data and a clean shutdown behind it.
    const second = startServer({ repositoryRoot, port, databasePath });
    try {
      const restartMs = await second.ready();
      return {
        startup: { status: "measured", readyMs: round(startupMs) },
        memory: {
          status: "measured",
          idleRssMb: round(idle),
          peakRssMb: round(peak),
          burstRequests,
        },
        restart: { status: "measured", readyMs: round(restartMs), signal: "SIGTERM" },
      };
    } finally {
      await stopServer(second.child);
    }
  } finally {
    await stopServer(first.child);
  }
}

/** Cold and unchanged indexing and search latency, in process on a generated vault. */
export async function measureIndexing({ repositoryRoot, directory, noteCount, queryRepeats }) {
  const { generateVault, QUERIES } = await import("./vault.mjs");
  const serverDist = join(repositoryRoot, "apps/server/dist");
  const { migrateDatabase, openDatabase } = await import(
    importFrom(repositoryRoot, "packages/database/dist/index.js")
  );
  const { createMemoryService } = await import(
    importFrom(repositoryRoot, "apps/server/dist/memory/create-memory-service.js")
  );
  const { createLogger } = await import(importFrom(serverDist, "logging/create-logger.js"));
  const vaultPath = join(directory, "vault");
  generateVault(vaultPath, noteCount);
  const database = openDatabase({ path: join(directory, "index.sqlite") });
  try {
    migrateDatabase(database);
    const service = await createMemoryService({
      obsidian: {
        vaultPath,
        excludedFolders: [],
        watch: false,
        writeEnabled: false,
        writableFolders: [],
      },
      database,
      clock: { now: () => new Date() },
      logger: createLogger({ level: "silent", secretValues: [] }),
    });
    if (service === undefined) throw new Error("the generated vault could not be opened");
    const first = nowMs();
    await service.reindex();
    const firstIndexMs = nowMs() - first;
    const second = nowMs();
    await service.reindex();
    const unchangedIndexMs = nowMs() - second;
    const chunks = Number(database.prepare("SELECT count(*) AS n FROM note_chunks").get()?.n);
    const timings = [];
    for (let repeat = 0; repeat < queryRepeats; repeat += 1) {
      for (const query of QUERIES) {
        const start = nowMs();
        service.search(query);
        timings.push(nowMs() - start);
      }
    }
    return {
      indexing: {
        status: "measured",
        notes: noteCount,
        chunks,
        firstIndexMs: round(firstIndexMs),
        unchangedIndexMs: round(unchangedIndexMs),
      },
      search: {
        status: "measured",
        queries: timings.length,
        latencyMs: summarize(timings),
        note: "in process FTS5 query latency over the generated vault",
      },
    };
  } finally {
    database.close();
  }
}

function importFrom(root, relativePath) {
  return new URL(`file://${join(root, relativePath)}`).href;
}

function messageRow(index) {
  const text = `message ${index} `.repeat(Math.ceil(MESSAGE_CHARS / 12)).slice(0, MESSAGE_CHARS);
  return JSON.stringify([{ type: "text", text }]);
}

const timestamp = () => new Date().toISOString();

/** SQLite write and read latency, and bytes per generated conversation, on a temp database. */
export async function measureDatabase({
  repositoryRoot,
  directory,
  conversations,
  conversationsPerDay,
}) {
  const { migrateDatabase, openDatabase } = await import(
    importFrom(repositoryRoot, "packages/database/dist/index.js")
  );
  const path = join(directory, "disk.sqlite");
  const database = openDatabase({ path });
  try {
    migrateDatabase(database);
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const baseline = fileBytes(path);
    const insertConversation = database.prepare(
      "INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
    );
    const insertMessage = database.prepare(
      `INSERT INTO messages (id, conversation_id, sequence, role, content_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'complete', ?)`,
    );
    const readMessages = database.prepare(
      "SELECT sequence, role, content_json FROM messages WHERE conversation_id = ? ORDER BY sequence",
    );
    const writeTimings = [];
    const readTimings = [];
    const ids = [];
    let counter = 0;
    const nextId = (prefix) => `${prefix}_${String(counter++).padStart(26, "0")}`;
    for (let conversation = 0; conversation < conversations; conversation += 1) {
      const conversationId = nextId("conv");
      ids.push(conversationId);
      const now = timestamp();
      insertConversation.run(conversationId, `Conversation ${conversation}`, now, now);
      for (let sequence = 1; sequence <= MESSAGES_PER_CONVERSATION; sequence += 1) {
        const start = nowMs();
        insertMessage.run(
          nextId("msg"),
          conversationId,
          sequence,
          sequence % 2 === 1 ? "user" : "assistant",
          messageRow(sequence),
          timestamp(),
        );
        writeTimings.push(nowMs() - start);
      }
    }
    for (const id of ids) {
      const start = nowMs();
      readMessages.all(id);
      readTimings.push(nowMs() - start);
    }
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const grown = fileBytes(path) - baseline;
    const bytesPerConversation = grown / conversations;
    const perDayMb = (bytesPerConversation * conversationsPerDay) / BYTES_PER_MB;
    return {
      sqlite: {
        status: "measured",
        journalMode: "wal",
        writeMs: summarize(writeTimings),
        readMs: summarize(readTimings),
      },
      disk: {
        status: "measured",
        conversations,
        messagesPerConversation: MESSAGES_PER_CONVERSATION,
        messageChars: MESSAGE_CHARS,
        bytesPerConversation: Math.round(bytesPerConversation),
        assumedConversationsPerDay: conversationsPerDay,
        perDayMb: round(perDayMb),
        perYearMb: round(perDayMb * 365),
        assumption:
          "text-only conversations without tool calls, runs, audit or index rows; real use grows faster, so treat this as a floor",
      },
    };
  } finally {
    database.close();
  }
}

function fileBytes(path) {
  return existsSync(path) ? statSync(path).size : 0;
}
